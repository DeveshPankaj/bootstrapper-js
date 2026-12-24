# Neural Network Builder

A canvas for building small neural networks node by node, training them in the window and watching
what each part does. It's meant for learning and trying ideas, so a network doesn't have to be a
standard one: any node can feed any other (loops included), each edge can apply its own learnable
function, and a node can be a formula. It also builds small transformers on text, and trains on
tables, Keras datasets and the user's own files. Other apps can make, train and use its networks
too, through the `nn.api` command ([reference](../api/nn.md)).

Files: `docs/public/mount/opt/apps/nn-builder/main.js` (the window, React through `execString`),
`core.js` (the engine, no DOM) and `api.js` (the interface for other apps, no DOM). Command
`ui.nn-builder`, registry id `nn-builder`, category AI. It's a registry app, so it isn't installed by
default.

## The engine (`core.js`)

`main.js` loads it with `execString`. The unit tests load it with `new Function`
(`testing/unit/nn-builder.test.ts`), so it uses no imports and exports with `Object.assign(exports, …)`.

- **Autodiff.** Reverse mode over whole batches. A `Tensor` is a `Float64Array` with a shape. Ops
  run inside `record()`, which keeps a tape, and `backward()` walks it in reverse. Broadcasting works
  when one size divides the other.
- **A neuron.** Each incoming edge applies its edge function. The results are combined (sum, mean,
  product, max or min), a bias is added, then the activation is applied. With linear edges, sum and
  a bias, this is the usual `φ(Σ wᵢxᵢ + b)`. With spline edges, no bias and a linear activation, it's
  a KAN node.
- **Dense neurons in one op.** A neuron whose edges are all `linear` from numbers, combined by sum,
  adds up `Σ wᵢxᵢ` with `weightedSum`: one tape entry for the whole sum instead of a multiply and
  an add per edge. Plain dense layers train about six times faster (a batch of 32 through a
  25 → 32 → 9 agent learns in about half a millisecond). The numbers and gradients are exactly the
  same: `usePlainSums(false)` turns it off, and the unit tests train the examples both ways.
- **Edge functions:**

  | Id | Function |
  |---|---|
  | `linear` | `w·x`. From a feature map into a dense node, a weight map (one weight per pixel). |
  | `affine` | `w·x + b` |
  | `identity` | `x` |
  | `poly` | `c₁x + c₂x² + c₃x³` |
  | `sine` | `a·sin(ω·x + φ)` |
  | `rbf` | `a·e^(−((x−μ)/s)²)` |
  | `spline` | piecewise linear, with learnable points (KAN) |
  | `formula` | any formula in `x` |

- **Activations** (`ACTIVATIONS`, by group):
  - basic: linear, relu, leaky, elu, selu, gelu, silu, mish, sigmoid, tanh, softplus, softsign,
    hardtanh, sin, gaussian, square, abs;
  - trainable: PReLU (`a`), Swish-β (`beta`), scaled tanh (`a`, `b`), learnable sine (`a`, `w`, `p`),
    cubic (`c0`–`c3`), PAU, a rational function (`p0`–`p3`, `q1`, `q2`), and a spline (9 knots,
    starting as SiLU);
  - gated: GLU, ReGLU, GEGLU, SwiGLU, SwiGLU-β and bilinear. A gated node gives each incoming edge a
    second weight `v` and itself a gate bias `c`: `out = gate(Σ vᵢxᵢ + c) · (Σ wᵢxᵢ + b)`;
  - custom: a formula in `z`.
- **Conv neurons** hold one k×k kernel per incoming map, so a conv node reading three maps has a
  3×3×3 kernel. Padding (same or valid) and stride are settings. Pool 2×2 halves a map, and a global
  pool turns a map into one number.
- **Formulas** (formula nodes, formula edges, the formula activation) are parsed by a small
  recursive-descent parser into a tree that is evaluated with tensor ops. Nothing is `eval`ed.
  - Only whitelisted functions are recognised (`FORMULA_FNS`: sin, cos, exp, log, sqrt, abs, tanh,
    sigmoid, relu, softplus, gelu, silu, gaussian, min, max, pow, …).
  - Any other name becomes a learnable parameter.
  - `x`, `x1`…`x9` are always input names in formula nodes, so `x2` in a one-input node is an error,
    not a parameter.
  - Limits: 300 characters, 12 parameters, nesting depth 40. Lookups are own-property only and the
    tables are null-prototype objects, so `constructor` or `__proto__` is just a parameter name.
- **Parameters** live on their node or edge as `{shape, data, learnable, init?}`. Each can be frozen
  (`learnable: false`). `init` holds an example's starting values, so Reset goes back to them.
- **compile(graph, data)** groups the nodes into loops (below), sorts them, infers what each one
  outputs (`info.kind`: a number, an H×W `map`, `tokens` or a T×D `seq`), creates missing parameters
  and returns `run(batch)`. Errors are per node, with a sentence each, and the canvas shows them on
  the node.
- **Output and loss:** regression uses MSE. Two classes use sigmoid cross-entropy on one output
  input. More classes need one output input per class and use softmax cross-entropy. Text uses
  `seq`: next-character cross-entropy at every position (a target of −1 isn't counted).

### Loops and gates

- **Loop edges.** An edge that closes a cycle is a loop edge (`loop: true`, `cfg.passes`, 1 to
  `MAX_PASSES` = 20, default 4). The window marks it when it's drawn (`closesLoop`).
  - Tarjan's algorithm finds the strongly connected parts (`loopGroups`). Inside one, a loop edge is
    *delayed*: it reads its source's value from the previous pass (zeros on the first).
  - The group runs as many passes as its largest loop edge says. A loop edge that no longer closes a
    cycle is an ordinary edge (`net.delayed` lists the active ones).
  - A cycle without any loop edge is an error on its nodes.
- **Gates.** A gate takes values (upper port) and conditions (lower port, `cfg.port: 'if'`).
  `g = σ(Σ wᵢ·condᵢ + c)`. Outside a loop it outputs `value · g`.
  - **In a loop:** g decides, per sample, whether the loop goes round again. A running mask `r` is
    the product of the gates so far. Each pass blends `r·new + (1 − r)·old`, so a closed gate freezes
    that sample. The passes used are `1 + Σ r`.
  - **Stopping:** when every sample's `r` is under 0.001, the loop stops early. `cfg.cost` adds
    cost × mean passes to the loss, which teaches it to stop where it can.
  - **Hard gates:** `cfg.hard` steps g to 0 or 1 going forward and passes the sigmoid's slope back
    (straight-through).
  - `run()` returns `passes` (per gate) and `loops`.
- **Gradients** flow back through every pass. A one-neuron loop's gradient matches finite
  differences (unit test).

### Sequences (transformers)

- `embed` (token ids → `E` [V, D], plus learned `P` [T, D] or fixed sine positions), `attention`
  (`q`, `k`, `v`, `o` [D, D], 1/2/4/8 heads, causal or not), `dense` (`W` [Din, Dout] at every
  position, `units` or one per character, any activation), `norm` (layer norm with `g` and `b`) and
  `add` (sum, mean, product, max or min of its inputs: residuals).
- Neurons don't read token ids or sequences; the error says to go through these nodes.
- `generate(net, data, ids, length, temperature, rng)` writes text one character at a time: greedy at
  temperature 0, sampled otherwise. It feeds the last T characters.
- `run()` returns `attn` (each attention node's weights, `{P, H, T}`), which the window draws.
- **Training:** `Trainer` with SGD, momentum or Adam, L1 or L2 regularisation, and gradient-norm
  clipping. A loss that stops being a number pauses training with a message.
- **Datasets** (`makeData(cfg, source?)`, seeded and deterministic). A problem is a kind of data:
  - Curve (regression on x ∈ [−3, 3]): line, sine, parabola, V shape, step, damped wave.
  - Points (2-D classification): circle, XOR, two blobs, moons, spiral, three blobs, three arms.
  - Images: 8×8 bars, shapes and digits 0–4; Keras MNIST and Fashion-MNIST (downloaded); your own.
  - Tables: made-up prices (regression) and fruit (four classes); Keras California housing
    (downloaded); your own.
  - Text: Tales (stories from a small original grammar, 30,000 characters, so there's always unseen
    text of the same kind), Verse (a short original poem, only learned by heart), Reverse (a puzzle:
    `abcde>edcba`, only the answer counts); your own.
  - Inputs pick a feature: x, x², x³/3, sin x, cos x for 1-D; x₁, x₂, x₁², x₂², x₁x₂, sin x₁, sin x₂
    for 2-D; the image; a table's columns; the text's token ids.
- **Tables** (`tableFromRows`, `fromTable`):
  - A number column is a feature scaled to mean 0 and spread 1. A text column gives one feature per
    value (one-hot, the 12 most common).
  - The target is the chosen column, else the source's, else the last one. A text target, or whole
    numbers with few values, makes it a classification. A regression target is standardized
    (`yScale` turns it back).
  - Parsers: CSV/TSV (`parseCSV`: quotes, BOM, `;` or tab, a header unless the first row is all
    numbers), JSON (`parseJSONTable`: an array of objects or of arrays, or columns), Excel `.xlsx`
    (`zipEntries` + `parseXlsxSheet` + shared strings) and NumPy `.npz` (`parseNPY`, `tableFromNpz`).
- **Text** (`fromText`): windows of T + 1 characters (T is the context, 8 to 64). Training windows
  come from the first part of the text and test windows from the rest; windows that straddle the cut
  are left out, so the test text is never seen.
- **Downloaded datasets** (`REMOTE`): MNIST, Fashion-MNIST (IDX, gzip) and California housing (CSV).
  - Each file is a GitHub raw URL pinned to a commit, with its exact size and sha256. Keras's own
    bucket sends no CORS headers.
  - `main.js` fetches them (no credentials, no referrer), checks both, gunzips with
    `DecompressionStream` and builds the source.
  - They're cached for the session (`sources`) and by the browser's HTTP cache, not in the vfs:
    AsyncMirror would keep tens of MB in memory for good.
- **The user's files** (main.js `loadFile`):
  - images: a folder with a subfolder per class (centre-cropped to 28×28 gray, up to 5000 pictures
    and 20 classes), or an `.npz`;
  - tables: `.csv`, `.tsv`, `.txt`, `.json`, `.xlsx`, `.npz` (`.xls` is refused with a reason);
  - text: any file (first 4 MB).
  - Up to 256 MB. Files are data: nothing in them is run.

## The window (`main.js`)

- **Canvas:** nodes are HTML elements over an SVG edge layer, with pan (drag or scroll) and zoom
  (⌘-scroll or pinch). Each node shows a thumbnail of its output over the test inputs:
  - a curve for regression, a heatmap for 2-D, its feature map for images;
  - for tables, a value-against-target scatter (or class bars). A table with fewer than 30 test rows
    shows its training rows too, up to 200 rows (`plotRows`): training rows are rings, test rows dots,
    and a Graph adds a legend;
  - for text, the sample's characters, a positions × features heatmap, or (the output) the guessed
    characters tinted by the chance given to the true one;
  - a gate in a loop shows how many passes each point took.
  Edges are coloured by weight. An edge with a non-linear function shows a small picture of it, and
  conv edges show their kernel.
- **Connecting:** drag from a node's right port. Letting go on a node connects it, unless
  `canConnect` refuses (into an input, the output into itself, …), which shows the reason. Letting go
  on empty canvas opens a menu of nodes to add there, already connected.
  - **Loops:** an edge back to an earlier node, or to the same one, becomes a loop edge. It arcs over
    the top, dashed, with a "↺ N" badge (gray when it closes no loop). A self-loop needs a real drag,
    not a click on the port.
  - **Gates** have two in-ports: letting go on the lower half connects a condition.
- **Graphs:** a Graph node plots whatever is connected to it, each in its own color:
  - lines over the data for regression, a heatmap per series for 2-D;
  - the sample image and maps or class bars for images, with ‹ › to step through test samples;
  - for tables, predicted against true values (with the diagonal) or a confusion matrix;
  - for text, the sample with the guessed next characters under it, then attention maps (where each
    position looks, with characters on the edges when there's room) and sequence heatmaps.
  It's resizable. A Loss graph shows training and test loss.
- **Data sidebar:**
  - Problem tabs and dataset tiles. Downloads show their size; your own files open the system file
    dialog.
  - A progress bar with Stop, and a file row with Choose and Reload.
  - Tables: a Predict menu (any column) with Regression / Classes, and "Add inputs" for the columns
    without one. Big image sets: Samples and Full / Half size. Text: the context length.
  - Text also gets a Generate panel: prompt, length, temperature.
- **Training:** each frame steps until about 30 ms are used (always at least once), so a transformer
  doesn't freeze the window. Drawing waits at least 3× its last cost, and measuring at least 160 ms
  or 5× its last cost.
- **Inspector:** the selected node's activation (with its curve and the band its inputs fall in),
  its parameters (editable, each with a lock to freeze it), a live formula for simple neurons
  ("y = 0.598·x + 0.402"), incoming edges with their functions, and conv kernels as pixel grids:
  one slice per input map, presets (blur, sharpen, Laplacian, Sobel x and y, lines, …), editable
  cells. An edge shows its function
  curve and parameters. With nothing selected, it shows the loss chart, network counts and tips.
  The new node types have their own: a gate's ports, cost and passes; an embedding's size and
  positions; attention heads, causal, and an attention map per head; dense size and activation; a
  loop edge's passes.
- **Examples** (Examples menu, grouped):
  - Basics: y = m·x + b, a formula `a·sin(b·x + c)`, two neurons on one graph, a classic network on
    the circle, one neuron with a function per edge, a KAN, SwiGLU on XOR, learnable activations on
    moons.
  - Images: conv on bars, conv with 3-D kernels on shapes, conv on digits, conv on MNIST (Keras).
  - Loops: one neuron fed its own output for two passes, which fits a V (at one pass it can only draw
    an S); a recurrent layer with a gate that decides per point when to stop (1 to 4 passes).
  - Transformers: a one-block tiny GPT on the tales (embedding, causal attention, MLP, residuals, layer
    norms); reversing five letters.
  - Tables: house prices, four kinds of fruit, California housing (Keras).
- **Files:** Save, Save As and Open use the system file dialog (`*.nn.json`). The file is
  `{format: 'nn-builder', version: 1, graph, data, train}`. `readGraph` checks every field and caps
  sizes (400 nodes, 3000 edges, 4096 numbers per parameter, 2000 characters of text). Unknown node
  types and edge functions are dropped. Names and notes are only ever rendered as text.
  - A table network also gets `model: {name, schema}` (its inputs, their scaling, and its outputs or
    classes; `writeSchema`), so an app can load it with `nn.load` and predict what the builder
    predicts.
  - Opening an app's model file (`data.dataset: 'app'`) opens it in a window of its own, as that
    app's model (below).
- **Session:** the network, dataset and training settings are kept in
  `~/.local/share/nn-builder/state.json` (shortly after each change, every 8 s while training, and when
  the window closes), so a new window
  picks up where the last one was. Windows close without asking.
- **Shortcuts:** Space play/pause, `.` one step, ⌘Z / ⇧⌘Z undo/redo, ⌘S / ⇧⌘S save, ⌘O open,
  ⌘A select all, ⌘D duplicate, Delete, F fit, Escape. Shift-drag selects a box.

## App models (`api.js`, the `nn.api` command)

The reference for app developers is [documentation/api/nn.md](../api/nn.md). Inside the builder:

- **`nn.api`** (`callable: false`, so launchers leave it out) returns `nnApi().forApp(app)`. `nnApi()`
  runs `api.js` through `execString` the first time, with `createApi(core(), env)`.
  - `env` holds the vfs, `pathPolicy`, `vfs:changed` announcements, a `MessageChannel` yield
    (`yieldTask`), `show` and `readTable`.
  - `show(model)` is `openWindow('ui.nn-builder', 'nn-model:<id>')`. `readTable` is the window's own
    `loadFile` for tables.
  - The models live in that module, which every window and app shares (one realm).
- **A window on an app's model** (`App` with `attach`): the canvas, inspector and training work on the
  model's own graph, data, network and trainer.
  - An edit calls `attach._setGraph(graph)`, which recompiles and emits `change`. The app keeps its
    object and sees the new network.
  - Training settings go through `attach.configure`. Reset is `model.reset()` (or the agent's).
  - The window follows the model's `train`, `data`, `episode`, `change` and `dispose` events, at most
    four times a second.
  - An agent's thumbnails use its newest remembered states (up to 120). Other models use their last
    200 test rows.
  - The Data section becomes `AppDataPanel`, and a chip in the toolbar says "Live · <app>", "From
    <app>" (a file), "App model" or "Closed".
  - Examples, New and Open are hidden. Nothing goes to the session file. Save writes `model.toJSON()`.
- **One window per model:** `reuseWindow('nn-model:<id>')` finds the window showing it. For a model
  that no longer exists, an ordinary builder window opens with a note saying so.
- **A file saved by an app** opens with `nnApi().load('Neural Network Builder', json)`. The window
  owns that model, and disposes it when it closes.

## Future: modules

Grouping nodes into a reusable module isn't built yet. The graph format leaves room for it: a module
would be a node whose `cfg` holds a sub-graph with named input and output ports, compiled inline.

## Tests

- `testing/unit/nn-builder.test.ts`:
  - numerical gradient checks of every op, activation and edge function, the transformer ops and a
    loop;
  - formulas, datasets, the file parsers (CSV, JSON, xlsx, NumPy, IDX);
  - every local example trains;
  - loops and gates, text generation, save and load, `canConnect` and error messages.
- `testing/scripts/test-nn-builder.mjs`: the window end to end.
  - The basics: learning m and b, freezing, drawing edges with the mouse, two series on a graph,
    activations, edge functions, formulas, kernels, conv training, undo, Save / Open, session restore,
    divergence, a hostile file.
  - Loops and gates.
  - The transformers with Generate, and frame times while one trains.
  - Tables, a CSV and a text file through the file dialog, the California housing download (MNIST too
    with `NNB_MNIST=1`).
  - Screenshots go to `testing/screenshots/nn-builder/`.
- `testing/scripts/check-nn-builder-datasets.mjs [--parse] [id…]` downloads every `REMOTE` file and
  checks its size, sha256 and CORS header. Run it after changing a URL or hash.
- `testing/scripts/debug-nn-builder-train.mjs [example|all] [steps] [seed]` trains examples in Node
  and prints loss, accuracy and ms per step (and samples for text, passes for loops). Downloaded
  examples run only when named.
- `testing/scripts/debug-nn-builder.mjs [port] [example] [light|dark]` opens an example, trains it
  for 3 s and takes screenshots.
- `window.__nnb` in the window's frame: `graph()`, `net()`, `data()`, `viz()`, `trainer()`,
  `train(n)`, `loadTemplate(id)`, `selection()`, `select(ids)`, `file()`, `running()`, `flush()`,
  `dataCfg()`, `changeData(patch)`, `loading()`, `generate(prompt, length, temperature)`, and
  `model()` (the app's model the window shows, or null).
- The interface for other apps: `testing/unit/nn-api.test.ts` (Node) and
  `testing/scripts/test-nn-api.mjs` (the browser, with Agent Arcade). See
  [documentation/api/nn.md](../api/nn.md#tests).

## Next

- Modules (above).
- `nn.api` for sandboxed pages. The IPC bus carries only data, so a broker command would pass rows,
  rewards and results instead of live models.
