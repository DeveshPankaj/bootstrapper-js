# ANOVA

Analysis of variance for students' research papers. You open a data file, choose the design, and
get a report to hand in or quote from: APA results, tables, charts, assumption checks, post hoc
tests, every formula with the data's own numbers, and a citation of the data with its SHA-256.

- **Where:** `docs/public/mount/opt/apps/anova/` (React through `execString`), command `ui.anova`,
  registry id `anova`, category Data.
- **Installing:** it's a registry app, not a default app, so it's installed from App Manager.
- **Opening files:** Files lists it under Open with for `.csv`, `.tsv`, `.xlsx` and `.ods`
  (`fileExtensions`). It's never the default for those types.
- **The old page:** it replaces `home/user1/projects/Anova.html`, an old stub page. That file is
  still shipped and left as it was.

## Modules

`main.js` loads the other files with `execString` from its own folder. All of them are in the
registry entry's `files`.

| File | What it holds |
|---|---|
| `stats.js` | Distributions: normal, t, F, χ², and the studentized range (`prangeUpper` / `qrange`), all as upper tails. Descriptives, Shapiro–Wilk (Royston), Levene / Brown–Forsythe, `p.adjust` methods, and the three analyses `runOneWay`, `runTwoWay`, `runRepeated`. No DOM. |
| `table.js` | File formats: CSV / TSV / JSON / XLSX / ODS (its own zip reader, inflate passed in), column types, missing values, and the canonical CSV the data hash is taken of. No DOM. |
| `analysis.js` | From a table and a setup (design, layout, roles) to the arguments of the analysis: `guessSetup`, `defaultsFor`, `runAnalysis`. Refuses bad setups with a message. |
| `report.js` | The report as blocks, rendered to HTML (MathML formulas, SVG charts) and Markdown (LaTeX formulas). Also the APA sentences, the plain-language reading, the citation and BibTeX. |
| `samples.js` | Three sample data sets with their sources: PlantGrowth (one-way), ToothGrowth (two-way), RoundingTimes (repeated measures). |
| `main.js` | The window. |

**No code from R in `stats.js`.** R is under the GPL and this repo is MIT, and *Numerical Recipes*
doesn't allow its code to be republished either. Up to 1.0.0 the studentized range, Shapiro–Wilk and
the normal quantile followed R's source, and the gamma and beta functions followed *Numerical
Recipes*. Since 1.0.1 they're written from the published formulas, each named at its function:

- **Normal:** a trapezoidal sum (Hunter & Regan, 1972). The quantile is Newton's method on it.
- **t and F:** the incomplete beta function's continued fraction (DLMF 8.17.22). **χ²:** a finite sum.
- **Studentized range:** its definition (Harter, 1960), as two trapezoidal sums. The range's own
  probabilities are kept per number of groups, so many comparisons cost little.
- **Shapiro–Wilk:** Royston's published approximations (1992, 1995).

They agree with high-precision values (mpmath) to 11 digits or more. The old studentized range was
less exact with few error degrees of freedom: for 25 groups, q = 20 and df = 2 it gave .0399, and the
right value is .0390. When changing any of this, start from a paper or the DLMF, never from R's source.

## Data in

- **Sources:** Open (the system file dialog: `.csv .tsv .tab .txt .json .xlsx .ods`), Paste (cells
  copied from a spreadsheet), a sample, or a path argument (Files' Open with).
- **Limits:** 64 MB per file, 200,000 rows, 500 columns, 5 million cells, 128 MB unzipped.
- **Spreadsheets:** every sheet is offered.
  - The window opens on the sheet chosen last time. Otherwise it picks the first sheet that can be
    analysed as guessed.
  - Choosing another sheet guesses the setup again when its columns aren't there.
- **First row:** Detect, Header or Data.
- **Numbers:** plain decimals, `1e3` notation and comma decimals (`5,3`).
- **Missing values:** empty, `NA`, `N/A`, `NaN`, `null`, `none`, `.`, `-`, `?`, `#N/A` and
  `missing`. The report says how many values were left out and why.
  - Independent groups: an observation without a number or a group is left out.
  - Repeated measures: a subject missing any condition is left out whole.

## Designs

| Design | Layouts | Tests |
|---|---|---|
| One-way | long (value + group columns) or wide (a column per group) | ANOVA with η², ω² and Cohen's f; Welch; Kruskal–Wallis; post hoc Tukey HSD (Tukey–Kramer), Games–Howell, Bonferroni or Holm (pooled-SD t) |
| Two-way | long (value + two factor columns) | Type III (SPSS) or Type II (car::Anova) sums of squares with partial η² and ω²; post hoc on each factor's marginal means |
| Repeated measures | wide (a column per condition) or long (subject, condition, value) | ANOVA with partial and generalized η²; Mauchly with Greenhouse–Geisser and Huynh–Feldt; Friedman with Kendall's W; paired t (Bonferroni or Holm) |

- **Assumption checks:** every design gets Shapiro–Wilk on the residuals and per group, plus
  outliers (1.5 × IQR). One-way and two-way also get Levene (median-centred) for equal variances.
- **Sphericity correction:** Automatic uses none when Mauchly's test passes. Otherwise it uses
  Greenhouse–Geisser when ε < .75, else Huynh–Feldt (Girden, 1992).
- **Refused setups:** the same column in two roles, a subject measured twice under one condition,
  and a factor with more than 50 levels.
- **Results against R:** the samples' results match R exactly. `testing/unit/anova.test.ts` holds
  the reference values: `aov`, `oneway.test`, `kruskal.test`, `car::leveneTest`, `shapiro.test`,
  `TukeyHSD`, `pairwise.t.test`, `friedman.test`, ez/afex for the sphericity figures, and `qtukey`.

## The report

- **Preview:** a `srcdoc` frame with `sandbox="allow-same-origin allow-modals"` and no scripts. The
  report's own CSP is `default-src 'none'; style-src 'unsafe-inline'; img-src data:`.
- **Print:** prints the preview (`contentWindow.print()`), which is also how to save a PDF.
- **Sections:** Summary, Data and citation, Descriptive statistics, ANOVA table, Robust and
  nonparametric tests, Assumptions, Post hoc comparisons, Figures, Formulas with this data, Method
  and settings, References. An appendix with the analysed data is optional.
  - Each section can be turned off in the Report panel.
  - Tables and figures are numbered APA-style.
- **Formulas:** MathML in HTML, each with its LaTeX source under a `LaTeX` disclosure. In
  Markdown they're `$$` blocks.
- **Charts:** SVG, light only so they print: means with 95% CIs and the points, an interaction plot,
  and Q–Q plots. Repeated measures adds a grey line per subject. Colours follow the dataviz palette
  order (`SLOTS`).
- **Saving:** Save offers Report (HTML), Report (Markdown) and Analysed data (CSV). ⌘S saves the
  HTML and ⇧⌘S the Markdown.
- **Copying:** Copy offers the APA results, the data citation, BibTeX and the data SHA-256.
- **Escaping:** everything from the data (column names, level names, file name, report fields) is
  text.
  - HTML: escaped.
  - Markdown text: CommonMark backslash escapes.
  - Markdown code spans: fenced one backtick longer than any run inside, so the text stays exact.
  - LaTeX: specials escaped, and `<` / `>` written as `\textless{}` / `\textgreater{}`.

### Citing the data: two hashes

- **File SHA-256:** the bytes as opened. For pasted text and samples, it's the UTF-8 text.
- **Data SHA-256:** what the citation carries. It's the hash of the *analysed* data as a
  canonical CSV, so the same values give the same hash from CSV, XLSX or ODS. The rules:
  - UTF-8, a header row, then one row per analysed observation in file order;
  - numbers as JavaScript prints them (shortest exact form);
  - a field quoted only when it holds a comma, quote or line break (quotes doubled);
  - LF after every line.
- **Wide layouts:** the rows stay wide, with an empty field for a cell that was left out.
- **Checking it:** Save › Analysed data (CSV) writes exactly those bytes. `shasum -a 256 file.csv`
  (macOS, Linux) or `certutil -hashfile file.csv SHA256` (Windows) must print the cited hash. The
  report explains this under Data and citation.

## State

`~/.local/share/anova/state.json` holds:
- the report defaults (author, institution, sections, options);
- the last folders;
- per source, the last 30: setup, sheet, header choice, citation fields and title. A source is a
  vfs path, `sample:<id>` or `paste:<hash>`.

## Tests and tools

- `testing/unit/anova.test.ts`: the distributions against high-precision values, the statistics
  against R, CSV / XLSX / ODS parsing, the
  canonical CSV and the samples' hashes, setup errors, and escaping in the report.
- `testing/scripts/test-anova.mjs`: the app in the OS. It installs from the registry, then runs
  the samples, the controls, files through the file dialog (a hostile CSV, a two-sheet XLSX, an
  ODS through Open with), Paste, the Data tab, saves and their hashes, ⌘S, Copy, and per-file
  memory. Screenshots in light and dark go to `testing/screenshots/anova/app-*.png`.
- `testing/scripts/debug-anova-report.mjs [sample-id|file …] [--no-shots] [--appendix]`: builds
  reports outside the OS. It writes HTML, Markdown and the canonical CSV to
  `testing/screenshots/anova/`, plus full-page screenshots.
- `testing/scripts/debug-anova-app.mjs <untick|keys|memory>`: one scenario in the OS, printing
  the state.
- `testing/scripts/lib/make-spreadsheet.mjs`: builds small `.xlsx` / `.ods` files for tests.
- **Test hook:** `window.__anova` in the window's frame has `state()`, `openPath`, `openSample(id)`,
  `openPasted`, `setSetup`, `setOptions`, `setMeta`, `report()` and `canonical()`.

## Gotchas

- **Chrome drops `<mover accent>` bars** inside some scripts and fences in the report's context,
  so a bar over a single letter (x̄) is `<mi class="ov">` with a CSS overline.
- **Math needs a math font:** the report names `STIX Two Math`, `Cambria Math`,
  `Latin Modern Math` and then `math`.
- **The preview is debounced:** typing in the report fields reaches the preview 300 ms later.
  Save and Copy build from the fields as they are (`fullReport`), so a title typed just before ⌘S
  is in the file. A new data source shows at once.
- **Subject columns:** in a wide repeated-measures layout, the subject column (often numbers) is
  not offered as a condition.
