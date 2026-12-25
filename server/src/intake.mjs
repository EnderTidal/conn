// Intake: the question set lives in ../../intake/questions.json (data, versioned).
// recommendSetup is a version 1 heuristic: plain keyword rules, no AI. It suggests; the owner decides.

export function findQuestion(intake, id) {
  for (const g of intake?.groups ?? []) for (const q of g.questions) if (q.id === id) return q;
  return null;
}

// Each rule: words that point to a job, and the bot we would suggest for it.
// Scope lists fact names from the intake questions. Playbook names are suggestions to write next.
const RULES = [
  { words: /lead|quote|estimate|follow.?up|callback|call back/i, bot: "Quote Bot", job: "Follow up on new leads and open quotes",
    first_playbook: "lead-and-quote-follow-up", scope: ["business_name", "services", "services_and_prices", "service_area", "business_hours", "tone_of_voice", "contact_details"] },
  { words: /review|reputation|rating/i, bot: "Review Bot", job: "Draft replies to new reviews",
    first_playbook: "review-replies", scope: ["business_name", "tone_of_voice", "policies", "contact_details"] },
  { words: /schedul|appointment|booking|calendar|dispatch/i, bot: "Scheduling Bot", job: "Offer times and confirm appointments",
    first_playbook: "booking-confirmations", scope: ["business_name", "business_hours", "service_area", "services", "tone_of_voice"] },
  { words: /invoice|bill|payment|books|bookkeep|receipt/i, bot: "Books Bot", job: "Prepare invoices and payment reminders for the owner to send",
    first_playbook: "invoice-reminders", scope: ["business_name", "legal_name", "services_and_prices", "policies", "contact_details"] },
  { words: /social|post|content|facebook|instagram|newsletter/i, bot: "Content Bot", job: "Draft social posts from recent jobs",
    first_playbook: "weekly-posts", scope: ["business_name", "services", "service_area", "tone_of_voice"] },
  { words: /research|competitor|market|prices? check/i, bot: "Research Bot", job: "Check public pages and competitor prices",
    first_playbook: "public-research", scope: ["business_name", "business_type", "service_area", "research_website", "research_google_profile", "research_review_sites"] },
];

const MAX_FIRST_FLEET = 3; // matches build/plan.md bullet 3: three real bots for one week.

export function recommendSetup(answers) {
  const text = [answers.ai_jobs_wanted, answers.ai_time_sinks, answers.lead_sources].filter(Boolean).join(" \n ");
  const hits = RULES.map((r) => ({ r, at: text.search(r.words) })).filter((h) => h.at >= 0).sort((a, b) => a.at - b.at);
  const chosen = (hits.length ? hits.map((h) => h.r) : [RULES[0]]).slice(0, MAX_FIRST_FLEET);

  // Everyone starts low. Draft only if the owner asked for drafts or more; never Auto at the start.
  const comfort = String(answers.ai_comfort ?? "");
  const startTrust = /draft|ok|approv|act/i.test(comfort) ? "Draft" : "Watch";

  const missing = ["business_name", "services", "business_hours", "tone_of_voice", "ai_jobs_wanted"].filter((n) => !answers[n]);
  return {
    heuristic: "v1 keyword rules (server/src/intake.mjs). A suggestion only; the owner decides.",
    bots: chosen.map((r, i) => ({
      name: r.bot, job: r.job, first_playbook: r.first_playbook, scope: r.scope,
      starting_trust: startTrust, start_order: i + 1,
      why: hits.length ? `The owner's answers mention this kind of work.` : "No job named yet. Lead follow-up is the default first job.",
    })),
    account_trust: "Low",
    spending: "Off. Version 1 has no spending.",
    never_without_ok: answers.ai_never_do ?? "Contacting a customer, any payment, anything public. Ask the owner to confirm.",
    missing_answers: missing,
    first_step: `Approve the suggested facts, then connect ${chosen[0].bot} alone and run its sample jobs before adding the next bot.`,
  };
}
