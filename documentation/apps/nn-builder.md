# Neural Network Builder

A canvas for building small neural networks node by node, training them in the window and watching
what each part does. It's meant for learning and trying ideas, so a network doesn't have to be a
standard one: any node can feed any other (loops included), each edge can apply its own learnable
function, and a node can be a formula. It also builds small transformers on text, and trains on
tables, Keras datasets, the user's own files and samples made by the user's own code. A trained
network answers for typed values or any picture, and any node's latent space can be seen in 3-D. Other apps can make, train and use its networks
too, through the `nn.api` command ([reference](../api/nn.md)).

Files: `docs/public/mount/opt/apps/nn-builder/main.js` (the window, React through `execString`),
`core.js` (the engine, no DOM), `api.js` (the interface for other apps, no DOM) and `sandbox.js` (runs
a Data loader's code). Command `ui.nn-builder`, registry id `nn-builder`, category AI. It's a registry
app, so it isn't installed by default. It replaced Model Builder (2026-12-28).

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
- **Resize** (`resizeMap`) turns an image or a feature map into another size: 8 to 64 pixels a side, or the
  dataset's own size. Shrinking averages and growing interpolates. `fit` keeps the proportions and pads,
  `crop` fills and cuts off the rest, `stretch` ignores them. Gradients pass through it.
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

### Predicting inside the network (JEPA)

- **Latent loss** (`latent`). Compares predictions (upper port) with other nodes of the network (lower port,
  `cfg.port: 'if'`), paired in the order they were connected. Its value is each sample's squared distance.
  - It adds `weight × (mean distance + spread × spreadLoss)` to what training minimizes. Targets are detached,
    so no gradient reaches them.
  - `norm` scales both sides to length 1 first, so only the direction counts.
  - `spread` asks the predictions to vary from sample to sample, each in its own way (VICReg's variance and
    covariance terms). Without it, the encoders can collapse to the same numbers for every sample.
  - A network with a latent loss trains without an output node (`net.trainable`).
- **Followers** (`cfg.follow` and `cfg.ema` on a neuron or conv neuron). Its weights, and those of its edges in
  order, are a moving average of another node's: `w = ema·w + (1 − ema)·source` after each step. They get no
  gradient. Both nodes need the same settings and inputs. Compiling copies the source again, so an edit or a
  reopened file starts the average from there.
- **Hidden quarters.** Two more inputs for images: the image with a quarter blanked out (`masked`) and which
  quarter it is, a 2×2 map (`hidden`). Training draws a new quarter for every sample of a batch; measuring and
  drawing use a fixed one per sample.
- **The digits example** ("JEPA · learn digits without labels"): six conv filters, global max pooling and four tanh
  neurons are the encoder. The predictor gets its four numbers for ¾ of a digit, plus which quarter is missing,
  and guesses the target encoder's four numbers for the whole digit. A linear probe reads the digit from the
  target's numbers and can't change the encoder.
  - Over 8 seeds and 2000 steps, the probe averages 97% (89 to 100). With the loss's weight at 0, so the encoder
    stays random, it averages 82% (54 to 96).
  - The spread term is needed: with normalized embeddings and no spread, the average fell to 76% (20 to 95,
    1500 steps, a predictor of 8), below a random encoder's 80%.
- **The Fashion example** ("JEPA · Fashion-MNIST"): 6,000 photos at 14×14, four tanh filters with 2×2 pooling, an
  embedding of eight linear neurons, a predictor of twelve, and a probe for the ten kinds of clothes.
  - Over 8 seeds and 1500 steps, the probe averages 69% (65 to 71), against 62% (58 to 67) for a random encoder.
    Trained on the labels, an encoder of this size reaches about 82%.
  - The digits network doesn't carry over: its probe has five classes, and global pooling loses where a garment's
    parts are (an encoder like it, with eight numbers, got 40%).
  - The same network takes MNIST when that's picked in Data: 73% against 52% (4 seeds).
  - Tried and dropped (800 steps, 3 seeds): showing one quarter instead of three (worse, and with a tanh embedding no
    better than a random encoder), and a second dense layer in the encoder (lower accuracy).
  - Both examples are built by `jepaNetwork` in `core.js`.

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
    SQLite databases are read in `main.js` (below).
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
  - tables: `.csv`, `.tsv`, `.txt`, `.json`, `.xlsx`, `.npz` (`.xls` is refused with a reason), and SQLite
    (`.db`, `.sqlite`, `.sqlite3`, …);
  - text: any file (first 4 MB).
  - Up to 256 MB. Files are data: nothing in them is run.
- **SQLite** (`readSqlite` in `main.js`): sql.js 1.10.3, SRI-pinned, loaded the first time a database is
  opened, into a hidden frame on the desktop document.
  - The Table menu lists the tables and views. The largest table is picked first; `dc.table` keeps the choice.
  - Up to 100,000 rows. Columns that hold only blanks or binary data are left out.
  - The database is only read, on a copy in memory.

### Data loaders

The Code tab's data comes from a **Data loader** node: a class in the style of PyTorch's `Dataset`, written
in JavaScript.

```js
class Squares extends Dataset {
  init() {
    this.length = 500;
  }

  index(i) {
    const x = this.random() * 6 - 3;
    return { x, y: x * x };
  }
}
```

- **`init()`** runs once and may be async. It sets `this.length`; without one, items are read until `index`
  returns nothing.
- **`index(i)`** returns item i as `{ x, y }` or `[x, y]`.
  - `x` is a number, a list of numbers (up to 4,096) or a grayscale image as rows of pixels (2×2 to 64×64).
    Every item has the same shape.
  - `y` is a class name or a number, or is left out (for a JEPA).
- **In the class:** `this.files`, `this.text(name)`, `this.json(name)`, `this.csv(name)` and
  `this.bytes(name)` read the files the node lists (up to 8, 64 MB in all). `this.random()`, `this.randn()`
  and `this.randint(n)` are seeded, so the same seed gives the same items. `console.log` shows in the editor.
- **What comes out** (`fromLoader`): numbers become columns scaled to mean 0 and spread 1, and the node gives
  the whole list; images work like any image dataset. Inputs can also read single numbers (`x1`, `x2`, …).
- **When it runs:** when the network opens, and after the code, the files or the seed changes. The last three
  runs are kept, so undo doesn't run it again. A network uses one loader.
- **The sandbox** (`sandbox.js`). The code can come with a network somebody else made, so it never runs in
  the window:
  - a hidden `sandbox="allow-scripts"` frame: an opaque origin with no storage, platform or access to the page;
  - its CSP is `default-src 'none'`, so it can't reach the network;
  - the class runs in a Worker there, one per run, for at most 60 seconds;
  - it gets the bytes of the files its node lists and nothing else;
  - `readOutcome` checks what comes back: at most 100,000 items and 8 million numbers, all finite.
- **Gotcha:** the app's code runs in the desktop's realm, so a message it posts to a frame inside its window
  has `e.source === top`, not `parent`.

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
- **Try it** (in the sidebar, once the network has a working output):
  - **Values:** a field per column (a menu for a text column), or x, or x₁ and x₂. The answer follows the typing
    and the training, in the data's own units, with every class's chance for a classification. A blank counts as
    the column's mean. "Fill in a test sample" shows the true answer beside it.
  - **A picture:** any image from the vfs, in any size, turned into grayscale and shown on the canvas in place of
    the sample. Inverted suits datasets with light drawings on black. "Back to samples" ends it.
  - **Its size:** a picture is resized to the dataset's size before it enters the network. With a Resize node
    right after the Image input ("Add a Resize node" puts one there), the picture goes in as it is and the node does the
    work (`net.anySize`), so the canvas shows both sizes.
- **3-D PCA** ("See it in 3-D (PCA)" on a node or a selection, or a Graph's "Shows" menu):
  - Each point is a sample (up to 400, test ones first), or a character's position for text.
  - **What counts:** only the connected nodes, all their values flattened into one list. So the number of
    dimensions is the sum of what each gives: 1 for a neuron, 196 for a 14×14 map. The Output gives what it predicts
    (every class's chance, or the number).
  - **How it's drawn** (`latentSpace` in `core.js`): one number is a line, two are a flat picture and three a space,
    all as they are, with the nodes' names on the axes. More than three go through PCA, and each axis says how much of
    the spread it holds. Past 8,192 numbers every k-th one is used, and the graph says so.
  - Drag to turn a 3-D one; double-click puts it back. Colors are the classes, or the target from low to high. Hover a
    point for its sample and, without PCA, its values.
  - It follows training. `pca()` starts from the last directions, so the picture turns instead of jumping.
    `debug-nn-pca-time.mjs` measures it.
- **The Data loader's editor** (Edit … on the node, or a double-click): highlighting, line numbers in errors, four examples to start from, the
  first items and the log. ⌘Enter runs it.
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
  loop edge's passes; a latent loss's weight, spread and pairs; which node a neuron follows.
- **Examples** (Examples menu, grouped):
  - Basics: y = m·x + b, a formula `a·sin(b·x + c)`, two neurons on one graph, a classic network on
    the circle, one neuron with a function per edge, a KAN, SwiGLU on XOR, learnable activations on
    moons.
  - Images: conv on bars, conv with 3-D kernels on shapes, conv on digits, conv on MNIST (Keras), two JEPAs that
    learn without labels, on digits and on Fashion-MNIST.
  - Loops: one neuron fed its own output for two passes, which fits a V (at one pass it can only draw
    an S); a recurrent layer with a gate that decides per point when to stop (1 to 4 passes).
  - Transformers: a one-block tiny GPT on the tales (embedding, causal attention, MLP, residuals, layer
    norms); reversing five letters.
  - Tables: house prices, four kinds of fruit, California housing (Keras).
  - Your own code: two linked rings from a Data loader, with a 3-D PCA of the raw points and one of the last
    hidden layer.
- **Files:** Save, Save As and Open use the system file dialog (`*.nn.json`). The file is
  `{format: 'nn-builder', version: 1, graph, data, train}`. `readGraph` checks every field and caps
  sizes (400 nodes, 3000 edges, 4096 numbers per parameter, 2000 characters of text). Unknown node
  types and edge functions are dropped. Names and notes are only ever rendered as text. A Data loader's code
  (20,000 characters) and its file paths are saved too; opening the file runs the code in the sandbox.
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
  - the JEPA parts: gradients, followers, hidden quarters, errors, and the example against a random encoder;
  - loops and gates, text generation, save and load, `canConnect` and error messages;
  - resizing, Data loaders (the worker's code run in Node, its errors, damaged replies), typed values and PCA.
- `testing/scripts/test-nn-builder.mjs`: the window end to end.
  - The basics: learning m and b, freezing, drawing edges with the mouse, two series on a graph,
    activations, edge functions, formulas, kernels, conv training, undo, Save / Open, session restore,
    divergence, a hostile file.
  - Loops and gates.
  - The transformers with Generate, and frame times while one trains.
  - Tables, a CSV and a text file through the file dialog, the California housing download (MNIST too
    with `NNB_MNIST=1`).
  - Screenshots go to `testing/screenshots/nn-builder/`.
- `testing/scripts/test-nn-jepa.mjs`: the JEPA examples in the window (training, their inspectors, undo, copying,
  Fashion-MNIST and MNIST from `testing/.cache/nn-datasets`).
- `testing/scripts/test-nn-own-data.mjs [try|sqlite|loader|pca|editor]`: Try it, SQLite, the Data loader and its
  sandbox, 3-D PCA. Without a part, all five run at once, each in its own browser.
  `debug-nn-loader.mjs` prints what a loader's sandbox says.
- `testing/scripts/debug-nn-jepa.mjs [example] [steps] [seeds] [dataset]` compares a JEPA example with a random encoder in Node;
  `sweep-nn-jepa.mjs '<json list of setups>' [steps] [seeds]` tries other sizes and settings.
- `testing/scripts/check-nn-builder-datasets.mjs [--parse] [id…]` downloads every `REMOTE` file and
  checks its size, sha256 and CORS header. Run it after changing a URL or hash.
- `testing/scripts/debug-nn-builder-train.mjs [example|all] [steps] [seed]` trains examples in Node
  and prints loss, accuracy and ms per step (and samples for text, passes for loops). Downloaded
  examples run only when named.
- `testing/scripts/debug-nn-builder.mjs [port] [example] [light|dark]` opens an example, trains it
  for 3 s and takes screenshots.
- `window.__nnb` in the window's frame: `graph()`, `net()`, `data()`, `viz()`, `trainer()`,
  `train(n)`, `loadTemplate(id)`, `selection()`, `select(ids)`, `file()`, `running()`, `flush()`,
  `dataCfg()`, `changeData(patch)`, `loading()`, `generate(prompt, length, temperature)`,
  `showPicture(pic)`, `tried()`, `pca(id)`, `sandbox()`, `sql()`, and `model()` (the app's model the
  window shows, or null).
- The interface for other apps: `testing/unit/nn-api.test.ts` (Node) and
  `testing/scripts/test-nn-api.mjs` (the browser, with Agent Arcade). See
  [documentation/api/nn.md](../api/nn.md#tests).

## Next

- Modules (above).
- `nn.api` for sandboxed pages. The IPC bus carries only data, so a broker command would pass rows,
  rewards and results instead of live models.
