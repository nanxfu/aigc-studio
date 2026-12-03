---
version: 1
slug: "web-studio-chat-decisions"
primary_target: "web/studio/ChatPanel.jsx"
related_targets: ["web/studio/chat/ChatDecisionCard.jsx", "web/styles/chat.css", "web/studio/hooks/useChatThread.js"]
---

# Assistant proposal choices

Primary target: web/studio/ChatPanel.jsx
Related targets: web/studio/chat/ChatDecisionCard.jsx, web/styles/chat.css, web/studio/hooks/useChatThread.js
Mode: Operate

Extend the established assistant conversation for desktop creators. When the assistant suggests multiple next steps, show two to four concrete choices with a brief explanation. A click continues the conversation and leaves a compact receipt; typing a different idea also remains available. Preserve existing clarification, generation confirmation, and exploration flows.

## Direction contract

THESIS: Decide at the suggestion itself with one click, without typing option numbers.

OWN-WORLD: Inherit the studio's monochrome tokens, system type, line icons, and quiet message surfaces. Flat option rows use full-width touch targets and separators; recommendation is a small text label.

STORY: Read the question, compare outcomes, then choose or focus the composer to express a different idea. The chosen proposal remains visible in conversation history.

FIRST VIEWPORT: Inline conversation card, question first, two to four stacked rows containing title and short explanation, followed by the custom reply action. No new overlay or navigation.

FORM: Existing assistant card extension; seed: none (pinned), “提供选项卡，让用户动动手指就能决策AI的提议”. Signature interaction: one click replaces the options with a selection receipt and starts the next turn. Hover uses existing neutral surface tint; no added entrance motion.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Verification

2026-12-03: Chat rendering 40/40, thread logic 16/16, Agent runtime 29/29 and host integration 65/65 passed. Workbench and site production builds passed. Real Chromium checks cover Chinese/light and English/dark at desktop and 390px, keyboard activation, duplicate-click prevention, custom replies, 44px custom action, and output retention through SSE and JSON responses. Preview responses are synthetic. Captures and interaction report: `.impeccable/review/chat-decisions/`.

Independent finish review requested two fixes: preserve generated results alongside decisions, and enlarge the custom reply touch target. Both scored resolved on recapture; final disposition `ship` applies to those fixes. The extension uses the existing DESIGN.md monochrome tokens, typography and line icons; no global system changes or new raster assets. Existing detector findings outside the new block remain outside scope.

2026-12-03 model preparation follow-up: generation proposals now bind a concrete variant and sampling values, disclose first download size, and submit a durable task that prepares local assets before generating. Tool receipts settle by toolCallId; persisted cards repair legacy running UI tools while unresolved tools show interrupted. Top-bar summaries include quality mode and precision. Real Chromium Studio flow with isolated fixture downloads and inference, plus 390px render, inspected at `.impeccable/review/agent-model-fix/`. In-thread finish review: ship for this bounded interaction fix; real large-weight GPU output quality remains outside this verification. DESIGN.md retains incumbent tokens, no new shipping raster assets.
