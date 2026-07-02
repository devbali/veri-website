TARGET fstar-c
VERI_VERSION 0.0.2

import FStar.Seq

# FairInference — τ-Token Fair Scheduling Kernel
#
# Translated from the SOSP 2026 paper (§5.1–5.4) using Veri DSL.
# The τ-fair scheduler enforces per-token deadlines, bounding latency
# spikes for well-behaved clients within d+τ of isolated execution.

# ── Performance coefficients (§5.4) ──
# Affine latency model coefficients for A100 80GB + Llama-3 8B.
# All times in microseconds.

class PerfCoeffs:
    cp_ns:      int32   # prefill constant overhead (ns)
    alpha_p_nspt: int32 # prefill per-token coefficient (ns/tok)
    beta_p_nspt:  int32 # prefill per-max-token coefficient (ns/tok)
    gamma_p_nspt: int32 # prefill per-request coefficient (ns/req)
    cd_ns:      int32   # decode constant overhead (ns)
    alpha_d_nspt: int32 # decode per-token coefficient (ns/tok)
    beta_d_nspt:  int32 # decode per-max-token coefficient (ns/tok)
    gamma_d_nspt: int32 # decode per-request coefficient (ns/req)
    max_headroom_us: int32 # max headroom: physical prefill budget (μs, default 500_000)
    tau_min_us:      int32 # tier-1 floor: scheduling quantum (μs, default 50_000)

# ── τ decomposition (§5.3) ──
# The total delay tolerance τ is split into:
#   τ_cache (KV cache restoration, default 80% of τ)
#   τ_prefill (prefill scheduling delay, remainder)
#   τ_decode (per-decode-step delay, independently configured)

class TauBreakdown:
    tau_us:       int32
    tau_cache_us: int32   # = tau_us * 0.8
    tau_prefill_us: int32 # = tau_us - tau_cache_us
    tau_decode_us: int32  # independently configured

# ── Request state ──
# Each request tracked by the alternate-history simulator (§5.3.2).

class FairinfReq:
    rid:               string(128)
    arrival_ts:        float64
    prompt_len:        int32
    real_decode_count: int32
    prefill_done:      bool
    is_complete:       bool
    ant_type:          int32    # -1=none, 0=prefill, 1=decode
    ant_end_ts:        float64
    ant_completion:    int32

# ── Documented invariants ──

CONSTRAINT FairinfReqInvariants:
    FORALL req IN reqs:
        req.ant_type != -1                              # every request gets a prediction
    FORALL req IN reqs:
        req.is_complete == 1 ==> req.ant_type == -1     # completed → no anticipation
    FORALL req IN reqs:
        req.ant_type >= 0 ==> req.ant_end_ts > req.arrival_ts  # no backward time jumps
    FORALL req IN reqs:
        active_kv_memory <= max_kv_tokens               # KV budget

# ── Latency estimation: pure functions (§5.4) ──

def fairinf_isolated_prefill_time(
    total_batch_sum: float64,
    max_token_size:  float64,
    batch_length:    float64,
    fairinf_n:       float64,
) -> float64:
    REQUIRES (total_batch_sum >= 0.0
              and max_token_size > 0.0
              and batch_length > 0.0
              and fairinf_n > 0.0)
    ENSURES result >= 0.0

def fairinf_isolated_decode_time(
    total_batch_sum: float64,
    max_token_size:  float64,
    batch_length:    float64,
    fairinf_n:       float64,
) -> float64:
    REQUIRES (total_batch_sum >= 0.0
              and max_token_size > 0.0
              and batch_length > 0.0
              and fairinf_n > 0.0)
    ENSURES result >= 0.0

# ── Per-token deadline (§5.3.2) ──
# d_k = arrival + T_ISO_k + τ_component
#   First token (k=0): T_ISO_0 = iso_prefill_time_us, τ = τ_prefill + τ_cache
#   Later tokens (k≥1): T_ISO_k = iso_prefill + k * iso_decode_time_us, τ = τ_decode

class TokenDeadline:
    rid:            string(128)
    uid:            string(128)
    token_index:    int32         # 0 = first token (prefill)
    iso_latency_us: int32         # T_ISO_k
    tau_applied_us: int32         # which τ component
    deadline_us:    int32         # d_k = T_ISO_k + τ (absolute μs)

def verified_first_deadline(
    iso_prefill_us: int32,
    tau_cache_us:   int32,
    tau_prefill_us: int32,
    arrival_time_us: int32,
) -> (deadline_us: int32):
    REQUIRES (iso_prefill_us >= 0
              and tau_cache_us >= 0
              and tau_prefill_us >= 0
              and arrival_time_us >= 0)
    ENSURES result >= 0

def verified_per_token_deadline(
    arrival_time_us:   int32,
    tokens_generated:  int32,
    tau_us:            int32,
    tau_cache_us:      int32,
    tau_prefill_us:    int32,
    tau_decode_us:     int32,
) -> (deadline_us: int32):
    REQUIRES (arrival_time_us >= 0
              and tokens_generated >= 0
              and tau_us >= 0
              and tau_decode_us >= 0)
    ENSURES result >= 0

# ── Headroom (§5.1, Algorithm 2) ──
# Each decode step accumulates slack:
#   headroom += Δdecode_ISO - Δdecode_MT
# This quantifies how much faster the request ran vs. its fair share.
# Capped at max_headroom_us (500ms) to bound prefill interruption cost.

def verified_update_headroom(
    prev_headroom_us:   int32,
    wp:                 int32,     # 1 if prefill step, 0 otherwise
    prefill_cost_us:    int32,
    wd:                 int32,     # 1 if decode step, 0 otherwise
    iso_decode_cost_us: int32,     # isolated decode latency
    mt_decode_cost_us:  int32,     # multi-tenant decode latency
    unused_slack_us:    int32,
    max_headroom_us:    int32,     # cap (500ms)
) -> (new_headroom_us: int32):
    REQUIRES (prev_headroom_us >= 0
              and max_headroom_us > 0
              and wp + wd == 1)    # exactly one of prefill or decode
    ENSURES (result >= 0
             and result <= max_headroom_us)

# ── Prefill-vs-decode decision (Algorithm 2, step 2d.i) ──
# If headroom ≥ prefill cost AND waiting prefills exist AND
# over-quota users are blocking well-behaved ones: prefill (retract first).
# Otherwise: decode.

def verified_prefill_vs_decode_decision(
    headroom_us:         int32,
    prefill_cost_us:      int32,
    decode_cost_us:       int32,
    now_us:               int32,
    has_waiting:          int32,   # boolean
    any_over_quota:       int32,   # boolean
    any_starved:          int32,   # boolean
    max_per_user_active:  int32,
    running_deadlines:    int32[], # per-request deadlines
    n_running:            int32,
) -> (decision: int32):
    # 0 = prefill (retract over-quota first if blocking well-behaved)
    # 1 = decode
    # -1 = no decision (let framework decide)

# ── User classification (§5.2) ──

def verified_is_over_quota(
    kv_usage: int32,
    fair_share: int32,
) -> (is_over: int32):
    REQUIRES (kv_usage >= 0 and fair_share > 0)
    ENSURES result == 0 or result == 1

def verified_is_well_behaved(
    kv_usage: int32,
    fair_share: int32,
) -> (is_good: int32):
    REQUIRES (kv_usage >= 0 and fair_share > 0)
    ENSURES result == 0 or result == 1

# ── EDF ordering (§5.1, Algorithm 2) ──
# Tier-based: tier 0 = overdue, tier 1 = within τ, tier 2 = far future.
# Within a tier, shorter negative-shortfall first (closer to fair share).

def verified_edf_key_tier(
    deadline_us: int32,
    kv_usage:    int32,
    fair_share:  int32,
    tau_us:      int32,
    now_us:      int32,
) -> (tier: int32):
    REQUIRES (fair_share > 0 and tau_us >= 0)
    ENSURES tier >= 0 and tier <= 2

def verified_edf_compare(
    tier_a:           int32,
    neg_shortfall_a:  int32,
    excess_a:         int32,
    tier_b:           int32,
    neg_shortfall_b:  int32,
    excess_b:         int32,
) -> (a_before_b: int32):
    ENSURES result == 0 or result == 1

# ── Kernel: rebuild event predictions ──
# Drives the alternate-history simulator forward, predicting the next
# scheduling event (prefill start, prefill end, decode step) for every
# active request using only isolated latency estimates.

def fairinf_run_rebuild_kernel(
    reqs:          STATE_READ_WRITE FairinfReq[],
    n:             STATE_READ_ONLY     int32,
    max_kv_tokens: STATE_READ_ONLY     int32,
    fairinf_n:     STATE_READ_ONLY     int32,
    until_ts:      STATE_READ_ONLY     float64,
) -> None:
    REQUIRES (n > 0
              and array_len(reqs) >= n
              and max_kv_tokens >= -1
              and until_ts >= -1.0)
    ENSURES (FORALL i IN range(0, n):
                 reqs[i].ant_type != -1
             and FORALL i IN range(0, n):
                 (reqs[i].is_complete == 1 ==>
                  reqs[i].ant_type == -1)
             and FORALL i IN range(0, n):
                 (reqs[i].ant_type >= 0 ==>
                  reqs[i].ant_end_ts > reqs[i].arrival_ts))
    DECREASES n

#TODO
