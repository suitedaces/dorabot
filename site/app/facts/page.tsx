import type { Metadata } from "next"
import { Navbar } from "../components/sections/Navbar"
import { Footer } from "../components/sections/Footer"
import { FACTS, FACTS_UPDATED } from "@/lib/facts"

export const metadata: Metadata = {
  title: "dorabot facts",
  description: "Plain facts about dorabot: what it is, where it runs, which models it uses, what it costs, what it is not.",
  alternates: { canonical: "https://dora.so/facts" },
}

export default function FactsPage() {
  return (
    <div className="min-h-screen bg-bg">
      <Navbar />
      <main className="mx-auto max-w-3xl px-4 py-16 sm:px-8">
        <h1 className="text-3xl font-bold tracking-tight">dorabot facts</h1>
        <p className="mt-3 text-sm text-text-muted">
          Plain statements, each checkable against the repo. Machine-readable copy at{" "}
          <a href="/llms.txt" className="underline hover:text-text">/llms.txt</a>. Updated {FACTS_UPDATED}.
        </p>
        {FACTS.map(s => (
          <section key={s.heading} className="mt-10">
            <h2 className="text-xl font-semibold">{s.heading}</h2>
            <ul className="mt-3 space-y-2 text-text-secondary leading-relaxed">
              {s.items.map(item => (
                <li key={item} className="pl-4 border-l border-border">{item}</li>
              ))}
            </ul>
          </section>
        ))}
      </main>
      <Footer />
    </div>
  )
}
