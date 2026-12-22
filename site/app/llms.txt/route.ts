import { factsAsText } from "@/lib/facts"

export const dynamic = "force-static"

export function GET() {
  return new Response(factsAsText(), {
    headers: { "content-type": "text/plain; charset=utf-8" },
  })
}
