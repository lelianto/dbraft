# Taste

## Workflow
- Before proposing or building features, verify each claimed gap against the actual source code and existing roadmap/plan; extend the previous plan rather than replacing it without an audit. Confidence: 0.8
- Prefer reusing existing tools (e.g. rclone for storage providers) and adding provider-specific config, onboarding, validation, and tests instead of reimplementing adapters from scratch. Confidence: 0.7
- Expects completed work to be verified with real end-to-end tests (full Go + web suites, live fixtures), not just unit-level checks, before reporting it done. Confidence: 0.65

## Tooling
- For browser tasks (e.g. Neon, Supabase consoles), drive the system-installed Chrome with the user's Default profile, not agent-browser's bundled Chrome, and avoid CDP/automation modes that trigger Google's "browser may not be secure" sign-in block. Confidence: 0.85

## Communication
- Do not publish performance or recovery-speed claims without real benchmark baselines; set targets only after collecting measurements. Confidence: 0.75
