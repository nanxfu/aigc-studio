# Queue popover

Primary target: `web/studio/QueuePopover.jsx`
Related targets: `web/studio/TopBar.jsx`, `web/styles/shell.css`, `web/studio/hooks/useSessionControl.js`.
Mode: Operate. This is an extension of the existing monochrome studio interface.

## Direction contract

THESIS: Keep task dispatch and recovery controllable within the top bar popover specified in `docs/JOB_QUEUE_UPGRADE_PLAN.md`.
OWN-WORLD: Preserve existing system type, grayscale tokens, 412px maximum popover width, compact row actions and native focus affordances.
STORY: Creators can pause dispatch, recover prior tasks, retry partial failures and inspect parallel compute sources without leaving their artwork.
FIRST VIEWPORT: Heading and controls above optional queue options; recovery banner appears only when necessary. Pipeline and grouped tasks share the scrollable body.
FORM: seed: none (pinned), “顶栏轻弹层（QueuePopover）” and “不新增多 Tab”. Signature interaction: expand a batch in place while preserving the active / queued / review sections. Existing presence timing and reduced motion behavior remain authoritative.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.

## Verification

2026-12-02: inspected real Chromium renders at 1440×900 light, 1024×720 dark and 390×844 light. Recovery, paused capsule, more controls, batch expansion and viewport bounds passed without page errors. No shipping raster assets added. Existing DESIGN.md tokens reused without a new visual identity.
Queue control, arbitrary failed-row retry, dependency hints, sorting and group membership have three offline client checks; all 38 client test files pass.
Independent finish review: ship. No blocking UI regressions; both themes, narrow viewport and expanded states inspected. Clear-finished remains in both the More disclosure and existing review header for continuity with current interaction. Screen-reader and touch-device paths were not separately verified.

2026-12-03: Local generation preparation runs under the submitted task ID with model/version fixed. The queue shows preparing/downloading progress, avoids counting that download twice, detaches cancelled tasks without aborting shared downloads, and preserves normal retry/recovery semantics. Real Chromium fixture flow and isolated host integration cover download through PNG persistence; see `.impeccable/review/agent-model-fix/`.
