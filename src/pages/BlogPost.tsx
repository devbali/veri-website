import { useMemo } from "react";
import { useParams, Link } from "react-router-dom";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";

// Import all blog post markdown files as raw strings
const postModules = import.meta.glob("/src/blog-posts/[!README]*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const BLOG_POSTS: Record<string, { title: string; date: string; desc: string; author: string }> = {
  "sorted-list-quickstart": {
    title: "Quick Start: Verified Sorted List with Veri DSL",
    date: "2026-06-17",
    author: "Dev Bali &amp; Veri MD Team",
    desc: "Write, lint, and compile a formally verified sorted list targeting Dafny → Rust.",
  },
  "fairinf-veri-experience": {
    title: "From Paper to Production: Implementing FairInference with Veri DSL",
    date: "2026-06-26",
    author: "Dev Bali",
    desc: "Building a verified LLM scheduler from an SOSP paper using Veri DSL, F*, and a lot of patience with LLM-driven experiments.",
  },
};

function slugFromPath(path: string): string {
  const parts = path.split("/");
  const file = parts[parts.length - 1];
  return file.replace(/\.md$/, "");
}

export default function BlogPost() {
  const { slug } = useParams<{ slug: string }>();
  const meta = slug ? BLOG_POSTS[slug] : undefined;

  const content = useMemo(() => {
    if (!slug) return "";
    for (const [path, raw] of Object.entries(postModules)) {
      if (slugFromPath(path) === slug) return raw;
    }
    return "";
  }, [slug]);

  if (!meta) {
    return (
      <div className="animate-fade-in py-16 text-center">
        <h1 className="text-2xl font-bold text-neutral-900 dark:text-white mb-4">
          Post not found
        </h1>
        <Link to="/blog" className="text-blue-600 dark:text-blue-400 underline">
          ← Back to blog
        </Link>
      </div>
    );
  }

  return (
    <article className="animate-fade-in py-16 max-w-3xl mx-auto">
      <Link
        to="/blog"
        className="text-sm text-blue-600 dark:text-blue-400 hover:underline"
      >
        ← Back to blog
      </Link>
      <header className="mt-4 mb-8">
        <h1 className="text-3xl font-bold tracking-tight text-neutral-900 dark:text-white">
          {meta.title}
        </h1>
        <div className="mt-2 flex items-center gap-2 text-sm text-neutral-500 dark:text-neutral-400">
          <time>{meta.date}</time>
          <span>·</span>
          <span>{meta.author}</span>
        </div>
      </header>
      <div className="prose max-w-none">
        <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeRaw]}>{content}</Markdown>
      </div>
    </article>
  );
}
