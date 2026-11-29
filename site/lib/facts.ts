// single source for /facts and /llms.txt. keep every line checkable against the repo.
export type FactSection = { heading: string; items: string[] }

export const FACTS_UPDATED = "2026-11-28"

export const FACTS: FactSection[] = [
  {
    heading: "What dorabot is",
    items: [
      "dorabot is an open-source personal AI agent for macOS. It runs 24/7 on your Mac, keeps persistent memory, proposes and executes goals, runs on a schedule, messages you on Telegram or WhatsApp, automates your browser, and ships an IDE-style desktop workspace in the same app.",
      "Website: https://dora.so. Source: https://github.com/suitedaces/dorabot. Community: https://discord.gg/FH99jkvMz.",
      "Built by Ishan Nagpal (https://twitter.com/ishanxnagpal). MIT license.",
    ],
  },
  {
    heading: "Where it runs",
    items: [
      "On your Mac. There is no cloud relay, no hosted VM, and no telemetry. The only network calls go to your AI provider's API.",
      "Platform: macOS on Apple Silicon (arm64). Shipped as a signed, notarized desktop app with one-click updates from GitHub Releases, plus a CLI (dorabot -g gateway mode, dorabot -i interactive, dorabot -m for a one-off message).",
      "All data stays local: SQLite database, workspace files, browser profile and sessions live under ~/.dorabot.",
    ],
  },
  {
    heading: "Models and cost",
    items: [
      "dorabot does not include a model. It wraps the one you already pay for.",
      "Providers: Claude through the Claude Agent SDK (uses your Claude Code subscription) and OpenAI Codex through the Codex SDK (uses your Codex subscription). API keys also work.",
      "The app is free and open source. No account, no metered credits, no usage fee from dorabot.",
    ],
  },
  {
    heading: "Memory",
    items: [
      "Persistent memory across sessions: a curated MEMORY.md, daily journals, and personality and user profiles (SOUL.md, USER.md) in ~/.dorabot/workspace. Full-text search over all past conversations.",
      "The agent writes and prunes its own memory. You can edit every file directly.",
    ],
  },
  {
    heading: "Autonomy",
    items: [
      "Goals and tasks: the agent proposes goals, writes plans, researches, and executes. You approve from the desktop app or from Telegram.",
      "Scheduling: recurring and one-off runs with iCal RRULE rules, including a periodic autonomous pulse where the agent reviews its tasks and acts without being asked.",
      "Research: the agent keeps its own research notes, tagged by project and searchable.",
    ],
  },
  {
    heading: "Channels",
    items: [
      "Telegram and WhatsApp are built in. Same agent, same memory as the desktop sessions. Send text, photos, voice notes and documents.",
      "Access is allowlisted per channel to your own account ids.",
    ],
  },
  {
    heading: "Browser and tools",
    items: [
      "Browser automation with 40 actions on your real Chrome profile over the DevTools protocol, so sites you are logged into stay logged in.",
      "Skills: Markdown SKILL.md files in ~/.dorabot/skills. Built-ins cover GitHub, email (himalaya), macOS control, PR review, memes, Polymarket, Remotion video, agent swarms and onboarding. MCP servers can be connected.",
      "Multimodal: send images, screenshots and diagrams; the agent sees them.",
    ],
  },
  {
    heading: "IDE workspace",
    items: [
      "File explorer, Monaco editor with autosave, git panel with staging and ahead/behind status, real PTY terminal with tabs, split panes and diff view.",
      "Run several agent sessions side by side in the same window.",
    ],
  },
  {
    heading: "Security",
    items: [
      "Scoped file access with always-denied directories (~/.ssh, ~/.gnupg, ~/.aws, credential stores). Token-authenticated gateway over a local Unix socket. Tool approval tiers configurable per channel.",
      "Supply chain: every dependency pinned to an exact version, new packages must be at least 7 days old, npm audit and Snyk run on every push.",
    ],
  },
  {
    heading: "What dorabot is not",
    items: [
      "Not a cloud service: there is no hosted version and nothing runs when your Mac is off.",
      "Not a model: you bring a Claude Code or Codex subscription, or an API key.",
      "Not available on Windows or Linux today.",
    ],
  },
  {
    heading: "Install",
    items: [
      "Download the DMG from https://github.com/suitedaces/dorabot/releases/latest, open it, drag to Applications. Onboarding handles setup.",
      "Or from source: git clone https://github.com/suitedaces/dorabot.git && cd dorabot && npm install && npm run build && npm link",
      "Docs: https://dora.so/docs",
    ],
  },
]

export function factsAsText(): string {
  const lines: string[] = ["# dorabot", "", `> Facts about dorabot, maintained in the repo. Updated ${FACTS_UPDATED}.`, ""]
  for (const s of FACTS) {
    lines.push(`## ${s.heading}`, "")
    for (const item of s.items) lines.push(`- ${item}`)
    lines.push("")
  }
  return lines.join("\n")
}
