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

Run `npm ci` and `npm run benchmark:optimizer` from a clone containing commit `f4c41fd`. The [benchmark](../scripts/benchmark-optimizer.ts) loads that solver from Git and uses the same dependencies and input data for both versions. It never reads a saved project. These measurements exclude the browser, rendering and file handling.

The seeded sample contains 1,000 jobs of 16–50 pieces, with widths of 5–29 inches and lengths of 5–48 inches. All use ⅛ inch kerf, zero trim and one material and thickness. Standard stock consists of 25 sheets of 48 × 96 inches. Mixed stock adds five 30 × 48 and three 60 × 60 sheets. Compare unplaced count first, sheet count second and stock area third. Both versions placed every requested part.

| 500 jobs each | Old sheets | New sheets | Improved | Tied | Worse |
| --- | ---: | ---: | ---: | ---: | ---: |
| Standard | 2,073 | 2,047 | 26 | 474 | 0 |
| Mixed | 2,104 | 2,078 | 123 | 371 | 6 |
| Total | 4,177 | 4,125 | 149 | 845 | 6 |

A second workload packs 1,200 identical 10-inch squares on 48 × 96 inch stock. Both versions consumed 34 sheets. One local Node 22 run measured **510 ms before and 5 ms after** (median of three runs, rounded). Identical pieces benefit especially from reuse. Timings vary with the machine, input and process warm-up.

## Dependencies and rollout

The initial production dependency audit reported 16 findings, including two critical and six high. The tested update moves Next.js to 16.5.2 and Better Auth to 1.7.30. After a clean install, `npm audit --omit=dev` reported four moderate findings in the Drizzle Kit and esbuild tooling chain. Recheck this when updating Drizzle Kit. The development login smoke test covered account creation, reuse and a rejected cross-origin request.

Before deploying, provide the web service with its production `DATABASE_URL`, session secret, allowed accounts and a persistent STEP volume. The startup script applies PostgreSQL migrations. Older SQLite files require separate migration planning. An empty database has no sign-in accounts while registration is closed. Verify the web homepage, database-backed login and backend `/health` separately after deploying.

## Verification

- `npm test` covers optimizer invariants, parts, unit conversion, persistence of plans, STEP selection, the sheet editor and calculators. Run `npm run lint` and `npm run build` for the full frontend checks.
- Use an isolated PostgreSQL database with `npm run db:migrate` and `npm run test:db`. The review used PostgreSQL 17.
- From `backend`, install `requirements-dev.txt` in a virtual environment and run `python -m pytest -q` with the OpenCASCADE runtime libraries available.
- The review also exercised a local production build in Chromium at 1440 × 900 and 375 × 820. A generated assembly had two copies of a drilled panel. Selecting face 0 yielded 100 × 16 mm with 200 mm depth. Expiring the server session and reopening restored that face. The mixed manual and imported sheet exported two profiles with two labels. The downloaded DXF passed an ezdxf audit.
- On the bookcase, pin a part, re-optimize, reload, verify the saved arrangement, and reset the pins. In a separate layout, delay a save, edit the margin again and click **Back to parts**. The second edit must be saved before leaving. These browser checks were run during the review and are manual repeat checks outside CI.

## Limits and next work

- Packing uses rectangles with 90° rotation and bounded heuristics. The six lower-scoring mixed cases are useful fixtures for further stock selection work. Grain locks, irregular contour nesting, stock price optimization and an ordered sequence of saw cuts remain open. A layout does not guarantee a guillotine cut sequence.
- Each layout accepts up to 5,000 pieces after assembly multipliers. Split larger jobs. The limit protects the browser from accidental quantity expansion. Very complex sheets can still take time to render or export.
- The parts editor uses millimetres internally. Projects keep their storage units. The layout engine works in inches. A versioned JSON value keeps the base plan in inches and overrides in project units. Legacy projects without base placements recompute on first use. Review older layouts after the corrected margin interpretation.
- The STEP service should be reachable only from the web service. The proxy supplies the authenticated owner. Temporary sessions expire after 24 hours and can be rebuilt from the original files. Keep the STEP volume and PostgreSQL backed up together. Deploy the web and CAD services together.
- The projection tests cover representative CAD shapes. Confirm the selected side, units, tool clearances and exported geometry in CAM before machining. The review did not include physical cuts.
