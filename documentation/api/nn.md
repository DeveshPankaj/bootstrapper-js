# Neural networks for apps (`nn.api`)

**Sources:** `docs/public/mount/opt/apps/nn-builder/api.js` (this interface) and `core.js` (the
engine). **Provided by:** Neural Network Builder (registry id `nn-builder`), which isn't installed by
default.

An app can make small neural networks, give them rows or game experience, train them and predict
with them, all in the page. They are the builder's own networks: `model.show()` opens one in a Neural
Network Builder window while the app keeps using it. What the user changes there (a neuron, an
activation, the learning rate) changes the app's network.

Agent Arcade (`opt/apps/agent-arcade/`, [its page](../apps/agent-arcade.md)) is a complete example:
three games whose agents learn with `nn.agent`. Second Guess (`opt/apps/second-guess/`,
[its page](../apps/second-guess.md)) is a regression one: a model with six outputs, trained with
sixty `trainOn` steps a second on the player's last five minutes of moves, saved and loaded with `maxRows`.

## Getting it

```js
const host = platform.host;
const nn = host.getCommand('nn.api') ? host.callCommand('nn.api', { app: 'My App' }) : null;
if (!nn || nn.version < 1) {
  // Not installed, or too old. App Manager opens filtered to the builder:
  host.openWindow('ui.pkg-manager', 'nn-builder');
}
```

- `{ app }` names your app. Everything you make carries that name: the builder shows
  "Live · My App", and `nn.models()` lists only your app's models.
- `callCommand` on a name nobody registered logs a warning and returns `undefined`. Check
  `getCommand` first.
- To start as soon as the builder is installed, subscribe to `host.commands$` and look again on each
  change. Agent Arcade's `App` does this.
- `nn.version` is 1. Later versions will only add to it.

**Where it works:** in code that runs with `platform` in the page's realm, such as an app's `main.js`
(which the loader runs through `execString`). Models are live objects. A sandboxed page
(`ui.sandboxed-app`, or any opaque-origin frame) can't use them, because the IPC bus carries only
data.

## A first network

```js
const model = nn.create({ name: 'Line', inputs: ['x'], outputs: ['y'], hidden: [8] });
for (let i = 0; i < 200; i++) {
  const x = Math.random() * 4 - 2;
  model.add({ x, y: 2 * x + 1 });            // the row carries its target
}
const result = await model.fit({ epochs: 80 }); // { step, loss, testLoss, rmse, … }
model.predict({ x: 0.5 });                      // ≈ 2
model.predict([{ x: 0 }, { x: 1 }]);            // [≈ 1, ≈ 3]
```

A classifier lists its classes instead of outputs:

```js
const side = nn.create({ inputs: ['a', 'b'], classes: ['left', 'right'], hidden: [6] });
side.add({ a: 0.3, b: 0.4 }, 'right');                                 // add(row, target)
side.add([{ a: -1, b: 0.2 }, { a: 0.5, b: 0.1 }], ['left', 'right']);  // add(rows, targets)
await side.fit({ epochs: 60 });                                        // { accuracy, … }
side.predict({ a: 0.6, b: 0.3 });  // { label: 'right', index: 1, probs: [0.01, 0.99] }
```

Mistakes throw an `Error` whose message can be shown to the user as it is: "The row has no x",
"inputs: list the names of what the network reads".

## What `nn.api` returns

| Member | |
|---|---|
| `version` | `1` |
| `activations` | ids for `activation`: `tanh`, `relu`, `sigmoid`, … |
| `optimizers` | `['sgd', 'momentum', 'adam']` |
| `limits` | `{ inputs: 64, outputs: 20, classes: 20, rows: 100000, nodes: 400, connections: 3000 }` |
| `create(spec)` | a new [Model](#model) |
| `table(source, opts)` | a Model that holds a table's rows ([Tables](#tables)) |
| `readTable(path, { table })` | async: a vfs file as `{ name, columns: [{ name, values }] }`. `table`: which table of an SQLite database (the largest by default) |
| `fromFile(path, opts)` | async: `table(await readTable(path), opts)` |
| `agent(spec)` | a new [Agent](#agents) |
| `load(pathOrObject, opts)` | async: a saved model, or an Agent if an agent was saved. `opts`: `maxRows` and `trainPct` for the rows it will keep, as in `create` |
| `models()` | your app's models that aren't disposed |

### `create(spec)`

| Field | |
|---|---|
| `inputs` | Required. What it reads: names, or objects (see below). |
| `outputs` | The numbers it predicts: names or objects. Default `['y']`. |
| `classes` | Class names, instead of `outputs`. |
| `target` | A classifier's target field in rows. Default `'class'`. |
| `hidden` | Hidden layer sizes, 1–64 each, at most 6 layers: `[16, 8]`, or `[]` for none. Default `[8]`. |
| `activation` | The hidden layers' activation, one of `nn.activations`. Default `'tanh'`. |
| `train` | Training settings ([below](#training-settings)). |
| `trainPct` | The share of added rows it trains on. Default 80; the rest are its test rows. |
| `maxRows` | The rows it keeps, at most 100,000 (the default). When full, each new row replaces the oldest. |
| `name`, `seed` | A name for the builder and files, and a seed for the starting weights. |

An input or an output is either a name or an object that also says how to scale it:

- `{ name, min, max }`: the range it lives in. Use this when you know it, such as a game's state.
- `{ name, mean, sd }`.
- `{ name, scale: false }`: used as it is.
- `{ name, categories: ['red', 'green'] }`, for inputs only: one input per category (one-hot).
- A bare name is scaled from the training rows, once, before the first training step
  (`prepare()`, which `fit` calls).

The 64-input limit counts each category.

### Rows and targets

- **A row** is an object with a field per input (`{ x: 1 }`), an array of values in input order
  (`[1]`), or the value itself when there's one input.
  - A categorical input takes the category's name.
  - `true` / `false` count as 1 / 0.
  - Extra fields are ignored. A missing numeric field is an error.
- **A target** is a number (one output), an object with a field per output, an array in output
  order, or a class name or class index.

## Model

### Properties

| Property | |
|---|---|
| `id`, `name`, `app` | `app` is the name given to `nn.api`. |
| `kind` | `'model'` or `'agent'`. |
| `task` | `'regression'` or `'classify'`. |
| `inputs`, `outputs` | Names. A classifier's outputs are its classes. |
| `rows` | Rows held. |
| `steps` | Training steps so far. |
| `history` | `[{ step, epoch, train, test, trainAcc, testAcc }]`: what the builder's loss chart draws. |
| `settings` | The training settings. |
| `size` | `{ neurons, connections, parameters }`. It changes when the network is edited in the builder. |
| `problem` | Why it can't predict (`''` when it can), such as an output node the user deleted in the builder. |
| `agent` | Its Agent, or `null`. |
| `disposed` | |

### Methods

| Method | |
|---|---|
| `predict(row)` | A number (one output), an array (several), or `{ label, index, probs }` (a classifier). A list of rows gives a list. |
| `add(row, target)` / `add(rows, targets)` / `add(rowsWithTargets)` | Keeps rows to learn from. Returns how many rows it holds. |
| `clear()` | Drops the rows. |
| `async fit(opts)` | Trains on the rows it holds ([below](#fitopts)). |
| `trainOn(row, target)` / `trainOn(rows, targets)` | One step on rows it doesn't keep. Returns the loss. |
| `evaluate()` | Progress on its test rows: `{ step, epoch, loss, testLoss, accuracy or rmse, … }`. |
| `evaluate(rows, targets)` | `{ loss, accuracy }` or `{ loss, rmse }` on those rows. Targets can come from the rows. |
| `reset()` | New random weights. Training starts over and the rows stay. |
| `configure(train)` | Changes training settings. Returns the new `settings`. |
| `prepare()` | Scales inputs and outputs that have no range from the training rows. `fit` calls it. |
| `clone(name?)` | A copy with the same network and weights, and no rows. |
| `async save(path)` | Writes a `.nn.json` file ([Files](#files)). Returns the path. |
| `toJSON()` | What `save` writes. |
| `show()` | Opens it in Neural Network Builder ([show](#show)). |
| `on(event, fn)` | Listens ([Events](#events)). Returns a function that stops listening. |
| `dispose()` | Lets it go. The builder window, if open, says the app has closed it. |

### `fit(opts)`

Trains a slice at a time (about `budget` ms, 12 by default) and lets the page run between slices,
so a window stays responsive. It resolves with the last progress.

| Option | |
|---|---|
| `epochs` | Passes over the training rows. Default 20. |
| `steps` | Training steps, instead of `epochs`. |
| `lr`, `batch`, `optimizer`, `clip`, `reg`, `regRate` | Training settings for this call only. |
| `onProgress(p)` | Called about every 200 ms and at the end. |
| `until(p)` | Return `true` to stop early, such as `(p) => p.rmse < 0.05`. |
| `signal` | An `AbortSignal` that stops it. |
| `budget` | Milliseconds per slice, 2–200. |

Progress `p` is `{ step, epoch, loss, testLoss, done, total }`. A classifier adds `accuracy` and
`trainAccuracy`; a model with one output adds `rmse` and `trainRmse`, in the target's own units.
Losses are on scaled targets.

`fit` throws if the model is already in a `fit`, if it has no training rows, or if training diverges
(the loss stops being a number). After a divergence, lower `lr` and call `reset()`.

### Training settings

`train` in `create`, `configure(train)`, or per `fit` call:

| Setting | Default | |
|---|---|---|
| `lr` | 0.03 | Learning rate, 1e-7 to 10. |
| `optimizer` | `'adam'` | `'sgd'`, `'momentum'` or `'adam'`. |
| `batch` | 16 | Rows per step, 1–1000. |
| `clip` | 5 | Gradient clipping (0: none). |
| `reg`, `regRate` | `'none'`, 0.001 | `'l1'` or `'l2'` regularization, and its rate. |

### Events

| Event | Payload | When |
|---|---|---|
| `'train'` | progress | During `fit` (about every 200 ms). For `trainOn` and agents: a smoothed loss every 25 steps. |
| `'data'` | `{ rows }` | After `add` and `clear`. |
| `'change'` | `{ reset }`, `{ settings }` or `{ graph }` | The network was reset, its settings changed, or it was edited in the builder. |
| `'episode'` | the agent's `stats` | An agent's episode ended. |
| `'dispose'` | `{}` | |

If you keep anything derived from the network (its `size`, say), refresh it on `'change'`.

## Tables

```js
const table = await nn.readTable('/home/user1/houses.csv');  // CSV / TSV, JSON, .xlsx, .npz, SQLite
const model = nn.table(table, { target: 'price' });          // or nn.fromFile(path, { target })
await model.fit({ epochs: 100 });
model.predict({ area_m2: 120, rooms: 4, city: 'Lyon' });
```

`source` is what `readTable` gives (`{ columns: [{ name, values }] }`) or an array of row objects. It
follows the builder's table rules:

- The target is the last column unless `target` names one.
- The task is classes when the target is text, or whole numbers with 10 values at most; otherwise a
  number. `task: 'regression'` or `'classify'` decides it.
- Number columns are scaled from the training rows. In a text column, its 12 most common values
  become categories.
- Rows without a target are skipped.

Options: `target`, `task`, `inputs` (the columns to use; default all), `hidden`, `activation`,
`train`, `trainPct` (80), `seed`, `name`, `maxRows`. The model keeps the table's rows and its test
split. `add` takes more rows, but by default the model holds only as many as the table had, so each
new row replaces the oldest. Pass a larger `maxRows` to keep them all.

`readTable` takes an absolute vfs path. Files are capped at 256 MB, tables at 100,000 rows and 200
columns.

## Agents

An agent learns to act from rewards: deep Q-learning with a replay memory, a target network and
double Q-learning.

```js
const agent = nn.agent({
  name: 'Paddle agent',
  inputs: [{ name: 'ball x', min: -1, max: 1 }, { name: 'paddle x', min: -1, max: 1 } /* … */],
  actions: ['left', 'stay', 'right'],
  hidden: [24],
});

// Each game tick:
const a = agent.act(game.observe());          // an index into actions
const { reward, done, truncated } = game.step(a);
agent.reward(reward, { done, truncated });    // it learns as it goes
```

- `act(state)` stores the step before it, and learns from a random batch of its memory every
  `learnEvery` stored steps, once `warmup` steps are in memory.
- `reward(r, { done })` ends the episode at a real end. Use `truncated` for a time limit: the episode
  ends, but that step isn't learned as an end.
- Set `agent.training = false` to play its best without exploring or storing anything (Agent
  Arcade's Watch). Set it back to `true` to learn again.

### `nn.agent(spec)`

| Field | Default | |
|---|---|---|
| `inputs` | | The state. Give ranges (`{ name, min, max }`) so the scaling is fixed from the first step. |
| `actions` | | Names (2–20), or a count. |
| `hidden`, `activation` | `[24]`, `'relu'` | |
| `lr`, `batch`, `clip`, `optimizer` | 0.001, 32, 10, `'adam'` | Or as `train: { … }`. |
| `gamma` | 0.95 | How much later rewards count. |
| `memory` | 20000 | Steps remembered. `memory × inputs` is at most 4,000,000. |
| `warmup` | 500 | Steps in memory before it learns. |
| `learnEvery` | 1 | Stored steps per learning step. |
| `targetSync` | 500 | Learning steps between refreshes of the target network. |
| `double` | `true` | Double Q-learning. |
| `epsilon` | `{ start: 1, end: 0.05, steps: 5000 }` | How often it explores, falling over `steps` actions; a number fixes it. |
| `name`, `seed` | | |
| `model` | | A regression Model with one output per action, to use instead of a new one. |

### Agent members

| Member | |
|---|---|
| `act(state, { explore })` | The action's index. `explore: false` takes the best action even while training. |
| `reward(r, { done, truncated })` | Adds to the last action's reward. `done` or `truncated` ends the episode. |
| `endEpisode({ truncated })` | Ends the episode without a reward. |
| `observe(state, action, reward, next, done)` | Stores a step the app made itself (from a log, a demo). `next` is `null` at an end. |
| `learn(n)` | `n` learning steps now. Returns the last loss, or `null` before warmup. |
| `q(state)` | The network's value for each action. |
| `training` | `true` or `false` (see above). |
| `epsilon` | The current rate. Set a number to fix it, `null` to go back to the schedule. |
| `stats` | `{ steps, learnSteps, episodes, epsilon, memory, loss, lastReturn, meanReturn, bestReturn, returns, training, diverged }`. `meanReturn` is over the last 20 episodes. |
| `actions`, `inputs`, `name`, `size`, `model`, `disposed` | |
| `reset()` | New weights, an empty memory, epsilon from the start. |
| `save(path)`, `toJSON()`, `show()`, `on(event, fn)`, `dispose()` | As on its model. |

What worked for Agent Arcade's games:
- Rewards around ±1, with a little shaping (a small reward for closing in on the ball).
- A time limit with `truncated`.
- About 12 ms of training per animation frame, so the window keeps drawing.

The settings are in `AGENT_SETTINGS` in `agent-arcade/games.js`.

## show()

`model.show()` opens a Neural Network Builder window on the live model, or brings its window to the
front if one is already open.

- The Data section shows the app, the inputs and outputs, and the rows, or the agent's steps,
  episodes, exploration and returns.
- Examples, New and Open are hidden. Save writes the model ([Files](#files)).
- Play and Step train on the app's rows. An agent learns only while the app plays, so for an agent
  they explain that instead.
- Edits change the app's model in place: same object, new `model.net`, a `'change'` event. An agent
  goes on learning with the edited network.
- Closing the window doesn't dispose the model. Disposing the model leaves the window open, marked
  Closed: the user can still look at the network and save it.

## Files

`save(path)` writes a `.nn.json` file that the builder opens too:

```js
{ format: 'nn-builder', version: 1, graph, train,
  data: { problem: 'table', dataset: 'app' },
  model: { name, app, schema, agent? } }   // schema: the inputs, their scaling, the outputs or classes
```

- Saved: the network, its weights, the input and output scaling, the training settings, and for an
  agent its settings, steps and episodes, so exploration carries on where it was.
- Not saved: rows, and an agent's memory.
- `save` needs an absolute path and refuses system folders (`/etc`, `/opt`, …). It creates missing
  folders.
- `nn.load(path)` gives a Model, or an Agent if an agent was saved. The model belongs to the app that
  loads it, and has no rows. Rows aren't saved, so neither is `maxRows`: give it again with
  `nn.load(path, { maxRows })` if the app adds rows.
- In the builder, a table network saved with table data (Save or Save As) gets `model.schema` too.
  So a network trained in the builder on a CSV can be loaded by an app, and predicts what the
  builder predicts.
- Opening an app's file in the builder shows it as that app's model ("From My App"), without rows.

## Limits and performance

- Everything runs on the page's main thread, on `Float64Array` batches.
  - A 5 → 16 → 3 network takes about 0.5 ms per step at batch 32
    (`testing/scripts/perf/bench-nn-mlp.mjs`).
  - `predict` is synchronous.
- Networks: 400 nodes and 3000 connections. Rows: 100,000 per model. Files: 8 MB.
- Models stay in the page until `dispose()`. Dispose yours when your window closes. Agent Arcade
  saves its brains and disposes them in its unmount cleanup.

## Security

- Every installed app is trusted. This interface runs in the page, like the apps that use it.
- Rows, names and files are data:
  - names are capped at 80 characters and shown as text;
  - a loaded file goes through the builder's checks (`readGraph` / `readSchema`, capped sizes);
  - nothing is evaluated: formula nodes use the builder's own parser.
- `save` refuses kernel-owned paths (`host.pathPolicy.isKernelOwned`).

## Tests

- `testing/unit/nn-api.test.ts`: models, classifiers, tables, agents learning, files, sizes and
  errors, in Node.
- `testing/scripts/test-nn-api.mjs`: in the browser.
  - An app's script.
  - `show()`, with edits in the builder reaching the app.
  - Saving and loading, and a builder table network used by an app.
  - Tables from a CSV (`fromFile`) and an Excel workbook (`readTable`).
  - Agent Arcade.
- `testing/unit/second-guess.test.ts` and `testing/scripts/test-second-guess.mjs`: Second Guess, a
  regression model trained while a game runs.
