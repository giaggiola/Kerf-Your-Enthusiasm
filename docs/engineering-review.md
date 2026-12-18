# Kerf engineering review

The review started at `f4c41fd`. It followed a part from a manual row or STEP face through material selection, rectangular nesting, saved edits and the files someone takes to the shop. The highest impact failures involved silently changing which parts would be cut.

## A bookcase that used an extra sheet

The bundled metric bookcase has 10 pieces, 6 mm and 18 mm stock, 3.2 mm kerf and a 10 mm sheet margin. The old screen passed the margin as padding around **every part**. Two neighbouring parts therefore needed 23.2 mm between them. The corrected screen reserves 10 mm at each sheet edge and 3.2 mm between parts. This change and the packing improvements together fit all ten parts on two sheets.

| Bookcase | Sheets | Unplaced | Unused area |
| --- | ---: | ---: | ---: |
| Before | 3 | 0 | 56.4% |
| After | 2 | 0 | 34.6% |

![New layout showing the whole two-sheet bookcase with metric labels](review/bookcase-after.png)

<details>
<summary>Original three-sheet bookcase at the same viewport</summary>

![Old layout showing three sheets and truncated inch labels in a metric project](review/bookcase-before.png)
</details>

## Findings and fixes

**High** means a plausible wrong cut, understated cost, lost edit or missing part. **Medium** means a performance problem or an interaction that could obstruct the workflow.

| Priority | Observed failure | Change and regression coverage |
| --- | --- | --- |
| High | Oversize pieces could appear twice, a sheet assignment could swallow a piece, and pinning could create stock beyond inventory. A 55-sheet job stopped at 50. | Track each expanded instance through all strategies. Reserve constrained inventory, keep unplaced pieces and check dimensions, material and thickness. See [optimizer cases](../src/lib/cut-optimizer.test.ts). |
| High | Sheet margins consumed extra material. Manual moves could violate kerf, overlap or leave the sheet without preventing export. | Separate edge trim from blade width. Validate the merged placements and total piece count before export. Exercise rotated parts, sheet moves, exclusions and stock changes in [plan tests](../src/features/cut-planning/domain/plan.test.ts). |
| High | Reopening a plan could recompute different placements under the same overrides. Editing a dimension could leave the old result available. | Store base placements and manual overrides separately. Invalidate layouts on input changes. Restore instance keys against available stock. Reapply only surviving constraints after re-optimization. |
| High | Translated subassemblies appeared on top of one another. A stale preview or the wrong face could drive a part's dimensions. | Compose nested transforms, preserve face identity including index zero, map triangles to CAD faces and ignore superseded requests. [Viewer tests](../src/features/cad-import/domain/step.test.ts) and [service tests](../backend/test_step_service.py) cover selection and recovery. |
| High | Profiles could lose circular or concave detail, and a failed STEP projection could leave a partial DXF. | Preserve visible boundaries, reject mismatches and fail the sheet when required geometry is missing. Convert the editor's top origin to the DXF bottom origin. [Geometry tests](../backend/test_projection.py) include curved and chamfered cases. |
| High | Saving could overwrite newer edits or leave a partial project after a failed replacement. Removing a referenced STEP file could break a part. | Lock and revision-check project writes, use transactions, preserve drafts and reject referenced-file deletion. Queue changes made during an in-flight save. See [PostgreSQL tests](../src/db/postgres.test.ts) and [parts tests](../src/features/cut-lists/domain/parts.test.ts). |
| High | Entering board length in feet understated volume and price by 12×. Negative fractions and invalid operations could produce misleading numbers. | Convert length consistently and validate operands. A 1 × 6 inch board 8 feet long now gives 4 board feet and $32 at $8 per board foot. See [calculator cases](../src/lib/fraction-utils.test.ts). |
| Medium | Long synchronous searches froze the page. Repeated cuts repeated the same work. | Run both layout flows in cancellable workers. Reuse placements for identical pieces, bound search and compare alternative strategies. Guard expansion before allocating instances. |
| Medium | Loading a parts table could restore entire CAD projects. Repeated meshing consumed memory and the viewer drew each face separately. | Use summary and parts-only reads. Deduplicate session restoration, cache meshes and native models with eviction, and build one indexed surface mesh per solid. |
| Medium | Selection and drag gestures interfered with each other. Some metric dimensions showed raw inch decimals. | Render scalable SVG sheets with unit-aware labels. Make pan, selection, pinning, undo, keyboard actions and touch usable together. See [editor cases](../src/components/canvas/layout.test.ts). |

## Measuring the optimizer separately

Run `npm ci` and `npm run benchmark:optimizer -- --extended` from a clone with both `602954e` and `f4c41fd` in its Git history. The [benchmark](../scripts/benchmark-optimizer.ts) uses identical input data and dependencies for each version. Its measurements exclude the browser, rendering and file handling.

Each plan first competes on how many pieces are left unplaced, then on sheet count, then on total stock area. For incomplete jobs that tie on these three measures, the larger placed area wins. The new search keeps the existing result unless a candidate scores better. For jobs with at most 128 pieces and eight stock rows, it can try three part orders and two MaxRects fit rules per sheet. It reuses each initial part order and skips pieces that cannot fit a free rectangle.

### Comparison with the previous release

The deployment workflow runs `npm run benchmark:optimizer -- --parity --extended` against `602954e`. A single lower-scoring job fails the check. Separate checks verify part identity and quantity, available stock, material, thickness, pins, sheet assignments, rotation, kerf, margins and bounds. Timing is recorded separately.

| Jobs | Improved | Tied | Worse | Sheets before → after | Unplaced before → after |
| --- | ---: | ---: | ---: | ---: | ---: |
| 500 standard stock | 35 | 465 | 0 | 2,047 → 2,012 | 0 → 0 |
| 500 mixed stock | 76 | 424 | 0 | 2,078 → 2,053 | 0 → 0 |
| 200 limited inventory | 16 | 184 | 0 | 795 → 794 | 1,928 → 1,922 |
| 8 demos and edge cases | 0 | 8 | 0 | 48 → 48 | 1 → 1 |
| 2,000 metric stock and offcuts | 473 | 1,527 | 0 | 12,266 → 12,094 | 5,033 → 4,729 |
| **3,208 total** | **600** | **2,608** | **0** | **17,234 → 17,001** | **6,962 → 6,652** |

The first 1,000 jobs contain 16–50 pieces, 5–29 inches wide and 5–48 inches long. They use ⅛ inch kerf, zero trim and one material and thickness. Standard stock consists of 25 sheets of 48 × 96 inches. Mixed stock adds five 30 × 48 and three 60 × 60 sheets. The limited-inventory jobs vary materials, thicknesses, quantities and clearances. The additional metric jobs use 1,220 × 2,440 mm sheets and up to three sizes of offcut, with kerf up to 3.2 mm and margins up to 22 mm. Some fixtures deliberately provide too little stock.

On the original 1,000 jobs, the new solver used **4,065 sheets** versus 4,125 in `602954e` and 4,177 in `f4c41fd`. Against the original solver, 233 jobs improved, 767 tied and none scored worse. This includes the six mixed-stock jobs where the intermediate release had regressed.

One local Node 22 run spent 5.50 seconds in the previous solver and 4.97 seconds in the new one across all 3,208 jobs. The limited-inventory subset took 238 ms versus 215 ms previously. The 1,200-piece repeated-square fixture took 6.06 ms versus 12.70 ms (median of three trials). Timings vary with workload and machine. The benchmark measures a fixed sample and does not establish universal optimality or speed.

## Dependencies and rollout

The initial production dependency audit reported 16 findings, including two critical and six high. The tested update moves Next.js to 16.5.2 and Better Auth to 1.7.30. After a clean install, `npm audit --omit=dev` reported four moderate findings in the Drizzle Kit and esbuild tooling chain. Recheck this when updating Drizzle Kit. The development login smoke test covered account creation, reuse and a rejected cross-origin request.

Before deploying, provide the web service with its production `DATABASE_URL`, session secret, allowed accounts and a persistent STEP volume. The startup script applies PostgreSQL migrations. Older SQLite files require separate migration planning. On a fresh database, the first verified Google sign-in for an address on the configured allowlist creates its account. The database tests simulate the Google provider while exercising the sign-in and callback routes. Verify the web homepage, database-backed login and backend `/health` separately after deploying.

## Verification

- `npm test` covers optimizer invariants, parts, unit conversion, persistence of plans, STEP selection, the sheet editor and calculators. Run `npm run lint` and `npm run build` for the full frontend checks.
- Use an isolated PostgreSQL database with `npm run db:migrate` and `npm run test:db`. The review used PostgreSQL 17.
- From `backend`, install `requirements-dev.txt` in a virtual environment and run `python -m pytest -q` with the OpenCASCADE runtime libraries available.
- The review also exercised a local production build in Chromium at 1440 × 900 and 375 × 820. A generated assembly had two copies of a drilled panel. Selecting face 0 yielded 100 × 16 mm with 200 mm depth. Expiring the server session and reopening restored that face. The mixed manual and imported sheet exported two profiles with two labels. The downloaded DXF passed an ezdxf audit.
- On the bookcase, pin a part, re-optimize, reload, verify the saved arrangement, and reset the pins. In a separate layout, delay a save, edit the margin again and click **Back to parts**. The second edit must be saved before leaving. These browser checks were run during the review and are manual repeat checks outside CI.

## Limits and next work

- Packing uses rectangles with 90° rotation and bounded heuristics. Grain locks, irregular contour nesting, stock price optimization and an ordered sequence of saw cuts remain open. A layout does not guarantee a guillotine cut sequence.
- Each layout accepts up to 5,000 pieces after assembly multipliers. Split larger jobs. The limit protects the browser from accidental quantity expansion. Very complex sheets can still take time to render or export.
- The parts editor uses millimetres internally. Projects keep their storage units. The layout engine works in inches. A versioned JSON value keeps the base plan in inches and overrides in project units. Legacy projects without base placements recompute on first use. Review older layouts after the corrected margin interpretation.
- The STEP service should be reachable only from the web service. The proxy supplies the authenticated owner. Temporary sessions expire after 24 hours and can be rebuilt from the original files. Keep the STEP volume and PostgreSQL backed up together. Deploy the web and CAD services together.
- The projection tests cover representative CAD shapes. Confirm the selected side, units, tool clearances and exported geometry in CAM before machining. The review did not include physical cuts.
