# From Paper to Production: Implementing FairInference with Veri DSL

Building a verified scheduler from an SOSP paper using Veri DSL, F*, and a lot of patience with LLM-driven experiments.

---

## What Is FairInference?

[FairInference](https://dl.acm.org/doi/10.1145/3694715.3695951) (SOSP 2024) introduces **τ-token fair scheduling** for LLM serving. The key idea: every client gets a delay budget τ (the "headroom") that accumulates during decode steps. When the accumulated headroom exceeds prefill cost, the scheduler interrupts decodes and admits waiting prefills — preventing starvation while maintaining throughput. The paper proves this is safe, but implementing it correctly is another story.

We set out to implement FairInference's scheduling kernel as a **verified C library** loaded via `ctypes` into SGLang's Python scheduler. The scheduler calls into verified C functions for every decision: which requests to prefill, who to evict, whether to decode or prefill next.

Here's what the experience taught us about using Veri DSL to bridge the gap from paper algorithm to production code.

## The Spec: FairInference in Veri DSL

The core of FairInference is the **alternate-history simulator** — a state machine that tracks every request's anticipated next event using only isolated execution latency estimates. This feeds the deadline computation that drives scheduling decisions.

Here's the executable specification in Veri DSL targeting F* → KaRaMeL → C:

```veri
TARGET fstar-c
VERI_VERSION 0.0.2

import FStar.Seq

class PerfCoeffs:
    cp_ns:      int32   # prefill constant overhead (ns)
    alpha_p_nspt: int32 # prefill per-token coefficient (ns/tok)
    beta_p_nspt:  int32 # prefill per-max-token coefficient (ns/tok)
    gamma_p_nspt: int32 # prefill per-request coefficient (ns/req)
    cd_ns:      int32   # decode constant overhead (ns)
    alpha_d_nspt: int32 # decode per-token coefficient (ns/tok)
    beta_d_nspt:  int32 # decode per-max-token coefficient (ns/tok)
    gamma_d_nspt: int32 # decode per-request coefficient (ns/req)
    max_headroom_us: int32 # max headroom: physical prefill budget (μs)
    tau_min_us:      int32 # tier-1 floor: scheduling quantum (μs)

class TauBreakdown:
    tau_us:       int32   # total delay tolerance
    tau_cache_us: int32   # KV cache delay = tau_us * 0.8
    tau_prefill_us: int32 # prefill scheduling delay
    tau_decode_us: int32  # per-decode-step delay
```

The deadline model is a pure function — all state arrives as explicit arguments, all times in microseconds:

```veri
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
```

And the headroom update — the heart of τ-fair scheduling — accumulates slack from decode steps:

```veri
def verified_update_headroom(
    prev_headroom_us: int32,
    wp:              int32,      # 1 if prefill step, 0 otherwise
    prefill_cost_us:  int32,
    wd:              int32,      # 1 if decode step, 0 otherwise
    iso_decode_cost_us: int32,   # isolated decode latency
    mt_decode_cost_us:  int32,   # multi-tenant decode latency
    unused_slack_us:  int32,     # unused slack this step
    max_headroom_us:  int32,     # cap (500ms)
) -> (new_headroom_us: int32):
    REQUIRES (prev_headroom_us >= 0
              and max_headroom_us > 0
              and wp + wd == 1)   # exactly one of prefill or decode
    ENSURES (result >= 0
             and result <= max_headroom_us)
```

Each decode step, headroom grows by `Δdecode_ISO - Δdecode_MT` — the difference between isolated and multi-tenant decode latency. This quantifies how much faster the request ran compared to its fair share. The prefill-vs-decode decision then compares accumulated headroom against the cost of running a prefill:

```veri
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
    # 0 = prefill (retract first if over-quota blocks well-behaved)
    # 1 = decode
    # -1 = no decision (let framework decide)
```

## The Results

After 4 rounds of spec refinement and many experiment cycles, the verified C scheduler ran across 10 experiments (hooks micro/macro, plain FCFS, and paper EDF), totaling over 14,000 completions with **zero crashes**:

| Experiment | Completions | TBT Entries |
|-----------|------------|-------------|
| Hooks micro τ=1 | 310 | 33,301 |
| Hooks micro τ=5 | 309 | 27,301 |
| Plain macro (FCFS) | 492 | 851,307 |
| Plain micro (FCFS) | 929 | 64,055 |
| Paper EDF macro τ=0 | 3,222 | 1,034,222 |
| Paper EDF macro τ=1 | 3,190 | 1,027,444 |
| Paper EDF macro τ=5 | 2,716 | 905,263 |
| Paper EDF micro τ=0 | 1,104 | 74,685 |
| Paper EDF micro τ=1 | 819 | 48,930 |
| Paper EDF micro τ=5 | 1,122 | 72,314 |

The scheduler correctly enforced fairness: bad users received zero tokens under τ=0, retractions targeted over-quota users, and multi-request prefills emerged naturally. The prefill-vs-decode engine made ~4,400 scheduling decisions during each 10-minute microbenchmark — every one of them flowing through verified C.

## The Iteration Story

### Round 1: The First Spec (~1 hour)

We wrote the initial Veri DSL spec directly from the paper's Algorithm 2. The spec described request state, the deadline model, headroom accumulation, and the prefill-vs-decode decision. The Veri pipeline compiled it to a C interface (F* → KaRaMeL), and we loaded it into SGLang via `ctypes`.

The spec compiled. The scheduler ran. And immediately broke — pool slots leaked, KV cache OOM'd, and headroom sat at 6μs instead of 500ms.

### Round 2: Debugging the Implementation (not the spec)

The 6μs headroom bug was a classic: `verified_update_headroom` expected 8 arguments, Python passed 7. The missing 8th parameter (`max_headroom_us`) read garbage from the C stack — effectively zero, capping headroom to nothing. The fix was one line in the Python wrapper. The spec was fine.

### Round 3: Resource leaks

The "engine says prefill, we don't have space" problem required discipline: allocate pool slots after the engine decides, free them when the decision is "decode." Another Python-side fix. The verified C engine was always correct — it told us what to do. We just weren't always following through.

### Round 4: The scheduler spin

At τ=0, with `sleep_on_idle=False`, the scheduler entered a tight loop — 89% CPU, 0% GPU, no log output. Adding `--sleep-on-idle` fixed it. Again, not a spec issue — a runtime configuration bug.

**The pattern:** every bug was in the glue code. The verified C functions themselves were correct on first compile. Veri DSL gave us confidence that the scheduling logic was sound; we could focus debugging on the Python-C boundary.

## The Under-Appreciated Thing: Spec Speed vs Experiment Speed

There's a fundamental asymmetry in systems work with LLMs:

| | Spec Iteration | Experiment Iteration |
|---|---|---|
| **Cycle time** | Minutes | 15-20 minutes per run |
| **LLM can mess up?** | Caught by linter + verifier before you see it | Silently: wrong config, killed processes, lost CSVs, OOMs, stuck processes, GPU zombies, SSH killed by `fuser -k` |
| **What you do** | Read, review, refine | Wait, monitor, debug |
| **Veri's role** | Guarantees interface consistency | Can't help (runtime is unverified) |

The Veri DSL linter catches syntax errors, type mismatches, and backend-incompatible constructs before the spec reaches you. The verifier proves the contracts hold. When you iterate on a Veri spec, you're iterating on **logic** — the toolchain handles soundness.

When you iterate on experiments, you're fighting entropy. An LLM kills the SSH connection and loses the CSV. Another one adds a flag that doesn't exist on the branch. A third runs experiments in parallel and corrupts both. The GPU goes OOM because the last process didn't free memory. The client hangs because one request has 6000 completion tokens. None of this is algorithmic — it's the accumulated friction of real systems.

**On this project, the spec took ~1 hour to write and compile. The experiments took ~3 days.** Most of that time wasn't running experiments — it was recovering from LLM mistakes, restarting after crashes, fixing glue code, and waiting for the next run to finish.

Veri doesn't solve the experiment problem. But it dramatically reduces the surface area of what can go wrong: the scheduling logic is verified, so when something breaks, you know to look at the boundary — the Python wrapper, the config, the GPU, the client. You never have to ask "is the scheduler algorithm correct?"

## What We'd Do Differently

1. **Write self-contained launch scripts from day one.** Every experiment should be reproducible by running `bash run_X.sh`. LLMs are bad at remembering which flags go with which venv-branch combo.

2. **Never trust `fuser -k` in an LLM-generated script.** It will kill SSH. Use `kill -9 <pid>` explicitly.

3. **Add `--sleep-on-idle` everywhere.** Scheduler spins at 100% CPU without it on some configurations.

4. **Check GPU memory between experiments.** Always. `nvidia-smi | grep python | awk '{print $5}' | xargs -r kill -9` before launching the next server.

5. **The Veri spec was the most reliable artifact in the project.** It compiled correctly on the first try, and every function it exported behaved exactly as specified. The 6 hours spent on the spec saved 60 hours of debugging algorithmic bugs that never materialized.

## Conclusion

Veri DSL turned a paper algorithm into verified C that ran correctly on the first compile. The challenges that remained — resource management, configuration, LLM-driven experiment chaos — were the challenges that Veri *can't* solve (yet). But by making the scheduling kernel correct-by-construction, Veri freed us to focus on those remaining challenges without ever doubting the core algorithm.

The repo is at [github.com/devbali/fairinf-sglang](https://github.com/devbali/fairinf-sglang) — the `experiments` branch has self-contained scripts and results. The source lives on `verity/minimal-scheduling-hooks` (verified C hooks) and `deadline-day` (paper EDF).

---

*Built with [Veri DSL](https://github.com/veri-md/veri-build) — Write specs, get verified code.*
