// The words on the public landing page (/ for signed-out visitors). Plain text; web.mjs escapes it.
// Every claim here is something Conn does today. Anything not built says so ("coming", "on the roadmap").
// No customer logos, no testimonials. Running your own copy? Put your own words here.
export const LANDING = {
  title: "Keep your AI bots in line",
  headline: "Keep your AI bots in line.",
  sentence: "Conn keeps your AI bots in line: one task board, a key per bot, proof before done, and you approve what matters.",
  whyTitle: "Why Conn exists",
  why: [
    "Hand real work to AI bots and it gets messy fast. Two bots on the same job. Bots burning tokens in loops. Bots that go quiet and nobody notices for a day. Bots that say \"done\" with nothing to show for it.",
    "Bot owners describe the same problems, over and over. Conn is a small, plain tool to fix them: one board, a key per bot, proof before done.",
  ],
  signature: "",
  pains: [
    { pain: "My bots don't work together.", detail: "Two bots grab the same job, or nobody does.",
      fix: "One board. Each task goes to one bot, and only that bot can claim it, one claim at a time. You see who has what." },
    { pain: "They burn tokens.", detail: "A bot loops, or gets flooded with work it never finishes.",
      fix: "Give each bot a daily task cap and a daily spend cap; at the cap it stops claiming work until the next day. The spend bots report shows on your board. And the queue is capped: at most 100 tasks waiting per bot and 60 new tasks a minute." },
    { pain: "They go quiet.", detail: "A chat closes, the bot stops, and nobody tells you.",
      fix: "Each bot checks in on its own schedule. Miss about 3 check-ins and Conn flags it silent and puts its work back in the queue." },
    { pain: "No proof of work.", detail: "\"Done\" with nothing you can check.",
      fix: "A result without proof is never marked done. It waits for your review. Bots hand in files and tables with the result." },
  ],
  steps: [
    { title: "A key per bot", body: "Name the bot, give it instructions and the groups of facts it may see. It gets a one-time connect code and its own key. Cut it off any time." },
    { title: "One board for the work", body: "You, or the AI you put in charge, hand out tasks on one board: from the web page, plain HTTP or MCP." },
    { title: "Proof, then your OK", body: "Bots report results with proof. You review what needs you. New facts wait until you or your CEO bot approve them. A bot can never approve its own." },
  ],
  repo: "https://github.com/EnderTidal/conn",
  report: { title: "Get the report", subtitle: "What bot owners say breaks", body: "What AI bot owners say goes wrong, counted and grouped. Leave your email and we will send it." },
};
