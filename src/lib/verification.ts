import { Schema } from "effect";

/**
 * How much verification the assistant does after it changes the place. The
 * user picks one beside the reasoning-effort control in the chat input;
 * every message carries the matching instruction, so the engine never has
 * to infer it.
 */
export const VerificationLevelSchema = Schema.Literal("off", "ask", "quick", "full");

export type VerificationLevel = typeof VerificationLevelSchema.Type;

/** Light verification is enough to catch a broken edit without a playtest. */
export const DEFAULT_VERIFICATION_LEVEL: VerificationLevel = "quick";

export interface VerificationOption {
  value: VerificationLevel;
  label: string;
  /** One line for the Settings list. */
  description: string;
  /** What the assistant is told to do at this level. */
  instruction: string;
}

export const VERIFICATION_OPTIONS: readonly VerificationOption[] = [
  {
    value: "off",
    label: "Off",
    description: "Make the change and report. No playtest, screenshot or reinspection.",
    instruction:
      "Do not verify the change. Do not playtest, take screenshots, re-inspect the place, or run checks. Make the smallest coherent change, then report what changed and what you did not check.",
  },
  {
    value: "ask",
    label: "Ask me",
    description: "Ask you to try the change in Studio instead of testing it itself.",
    instruction:
      "Do not test the change yourself: no playtests, screenshots or reinspection. When the change is ready, ask the user to try it in Studio and tell you whether it works, then wait for their answer before doing anything else.",
  },
  {
    value: "quick",
    label: "Quick check",
    description:
      "Re-read the changed code and take one screenshot. No playtest or simulated clicks.",
    instruction:
      "Verify in one short pass: re-read the code and properties you changed, and take at most one screenshot if the change is visual. Do not run playtests, scripts, log checks or simulated clicks. If a change is an interaction you cannot confirm without using it, report it as unverified and ask the user to try it instead of clicking around. Stop as soon as that check confirms the change is in place.",
  },
  {
    value: "full",
    label: "Full test",
    description: "Playtest, read the output and logs, and check screenshots before reporting.",
    instruction:
      "Verify thoroughly before reporting: playtest the place, read the playtest output and logs, take screenshots of the result, and check the flows your change touches. When you exercise a control, target it by its real name or API instead of guessing coordinates, and confirm the input actually hit it before judging the result. Fix what fails.",
  },
];

function optionFor(level: VerificationLevel | null | undefined): VerificationOption {
  return (
    VERIFICATION_OPTIONS.find((option) => option.value === level) ??
    VERIFICATION_OPTIONS.find((option) => option.value === DEFAULT_VERIFICATION_LEVEL) ??
    VERIFICATION_OPTIONS[0]
  );
}

/**
 * The system-prompt note for a verification level. It is appended to every
 * message the user sends so a chat-only or inspect-only turn does not turn into
 * a long testing pass unless the user asked for one.
 */
export function verificationGuidance(level?: VerificationLevel | null): string {
  const option = optionFor(level);
  return [
    `## Verification level: ${option.label}`,
    "The user chose how much verification BloxMind does after changing the place. Follow this level; it overrides any general instruction to verify. A test the user asks for in their own message still runs.",
    option.instruction,
    // Geometry QA is construction, not runtime verification: it is what keeps a scene
    // correct while building, and the post-mortem showed skipping it hides real bugs.
    "Static geometry checks (bloxmind_geometry_qa) are part of building, not testing: you may run them to keep the scene correct at any level, but they do not verify runtime behaviour, so do not report them as proof that the game works.",
    "Before treating a check as failed, confirm it targeted the real instance or control. A missed click or wrong target is a test mistake, not a bug: correct the check at most once, then report it as unverified instead of investigating further. Never re-run a check that already passed or chain extra checks after one passes.",
    "Report what you checked; never claim something works if this level did not check it.",
  ].join("\n\n");
}

/**
 * The one-click game verification prompt. Sent as its own turn from the composer's
 * Verify button: the assistant playtests the current place briefly, collects runtime
 * errors, takes a screenshot when it can, and reports a compact pass/fail summary.
 * Bounded on purpose — one short playtest, one screenshot, one report — so verifying
 * a game is a single click instead of a planning exercise.
 */
export function buildVerificationPrompt(): string {
  return [
    "Verify the current game now. Run one short verification pass and report the result:",
    "",
    "1. Start a playtest of the open place.",
    "2. Let it run briefly (about 20–30 seconds) so startup code, spawning and the main loop get exercised.",
    "3. While it runs, read the output/log for errors and warnings (for example via LogService with execute_luau in the Server data model). Note every distinct error, where it came from, and how often it repeats.",
    "4. Confirm the basics actually work: the player/spawn loads, the camera view is sane, and nothing obvious is broken on screen. Take one screenshot of the spawn/main view if your tooling supports it.",
    "5. Stop the playtest when done.",
    "",
    "Then report compactly:",
    "- Verdict: PASS or FAIL (FAIL if any error breaks gameplay, or the place does not load/spawn correctly).",
    '- Errors found: each distinct error with its source, or "none".',
    "- What you checked: playtest runtime, spawn/camera, and anything from this conversation's recent changes that you could confirm.",
    "- Fixes: if an error has a clear, small cause, fix it and re-run the playtest once to confirm; otherwise list what needs fixing instead of guessing.",
    "",
    "Do not rebuild or redecorate the game during verification. Do not start a second playtest unless the first one could not run at all.",
  ].join("\n");
}
