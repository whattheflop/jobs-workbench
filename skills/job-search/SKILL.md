---
name: job-search
description: Find, verify, and compare job openings across boards and employer sites. Use for multi-board searches, résumé matching across sources, and searches without a specified board.
---

# Job search

Choose sources that fit the user's geography and role. Follow any explicit source restriction. For board-specific controls, read [SEEK](../job-search-seek/SKILL.md), [LinkedIn Jobs](../job-search-linkedin/SKILL.md), [Indeed](../job-search-indeed/SKILL.md), or [open-web discovery](../job-search-web/SKILL.md). Use public pages in an isolated session or an explicitly authorized browser. See [Browser setup](../../docs/agent-browser.md) for named sessions and tab ownership.

1. Carry forward the role, location, remote eligibility, seniority, employment type, date window, pay and exclusions. Check the displayed location and applied filters after submissions, redirects and pagination. Use adjacent titles and responsibility keywords when needed.
2. Track source, query, filters, pages reviewed, unique IDs and access limits. For large searches, collect candidate IDs first and checkpoint complete records as you verify them. Stop at the agreed coverage and disclose any shortfall.
3. On opening a card, confirm the selected ID, title and employer. Wait for the actual description to match too. Split panes can show the previous ad or a new heading above stale content. Expand the description, scroll through its final section, and refresh the snapshot after interactions. Try a normally accessible direct employer or board posting if a pane is partial. Record inaccessible or expired leads separately from verified openings. If a site presents an access challenge, stop that route and use public sources or user-provided material.
4. Deduplicate repeated board IDs and compare cross-posts using employer, title, location, requisition and duties. Keep alternate links and preserve separate regional requisitions when the evidence distinguishes them.
5. Rank verified openings against the user's criteria. For résumé matching, reference relevant experience from material supplied for the task and identify gaps in evidence. Keep résumé details private and seek explicit authorization before any on-site save, alert, application, upload or message.

## Capture and import

Capture title, employer, source, direct job URL or listing ID, requisition ID if available, retrieval date, posted date or displayed age, location, workplace arrangement, eligible hiring locations, and employment terms. Include material responsibilities, required and preferred qualifications, work rights, sponsorship, and application route. Capture the full description when requested or needed for import. Preserve pay currency, period, and basis, and attribute employer figures and board estimates separately. Note important unknowns and conflicts, such as a Full-time chip alongside a fixed-term contract described in the ad.

For undisclosed pay, start with the same requisition or a verified cross-post. Use comparable company roles and market data as estimates with sources and scope. Compare geography, level, currency, pay period and base versus total compensation before using figures to rank roles.

For manual workbench import, save authorized records in a local JSON array or a report object with `board` and `jobs`. Each job needs a title plus a URL or listing ID. Follow the [workbench import instructions](../../workbench/README.md) and use the shape shown in [demo jobs](../../demo/jobs.json). Check that the imported jobs match the source records.
