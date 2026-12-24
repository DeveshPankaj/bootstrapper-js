# Second Guess

A neon arena shooter against the Oracle, a boss that learns how you move while you play. It fires
where it thinks you're going and closes rings of bolts on the spot it foresees, so the way to win is
to stay unpredictable. Its guesses come from a Neural Network Builder network made through the
[interface for other apps](../api/nn.md), trained live from your play. Show network opens it in the
builder while you play.

Or let **the pilot** fly: a second network that learns to play by itself (deep Q-learning), while the
Oracle learns the pilot with a brain of its own. You | Pilot in the toolbar switches between them.

Files: `docs/public/mount/opt/apps/second-guess/`.

| File | What it is |
|---|---|
| `main.js` | The window (React through `execString`): the loop, keys, overlays, side panel, saving |
| `game.js` | The game: pure and seeded, no drawing |
| `brain.js` | The Oracle's learning: rows from play, training, the boss's aim, the scores |
| `pilot.js` | The pilot: what it senses, its moves, what it earns, its decisions |
| `draw.js` | Canvas 2D drawing, neon with bloom |
| `sound.js` | Sounds synthesized with Web Audio (no files) |

Command `ui.second-guess`, registry id `second-guess`, category Games. It's a registry app. Without
Neural Network Builder it plays with straight-line guesses, and there's no pilot.

## Playing

- **Keys:** arrows or WASD move, Shift is slow and precise (the hitbox shows), Space or P pause,
  Esc pauses or resumes, Enter starts, G shows or hides its guess, M mutes. A gamepad works too:
  the left stick or the d-pad, and a shoulder button for slow.
- **Shooting:** your ship fires straight up all the time, so you hit the Oracle by getting under it.
- **Shields:** you have three. A hit takes one, clears the bullets close to you and makes you safe
  for 1.6 s.
- **Shards:** the green ones give 50 points and six seconds of triple shot (stacking to nine).
- **Grazes:** passing within 18 units of a bullet scores 5.
- **Win:** the Oracle has 300 health, and winning adds 1,500 plus 500 per shield left.
- **Phases:** at two thirds and one third of its health it changes phase (Omens, Visions, Prophecy).
  It pauses briefly, then fires faster and adds patterns:
  - **Rings:** bullets out in every direction.
  - **Spirals:** arms of bullets turning as they leave.
  - **Aimed bolts:** a short charge, then bolts at where it thinks you'll be when they arrive. They
    come in bursts, with side bolts in the last phase.
  - **Foresight:** a ring of bolts around the place it guesses you'll be 0.8 s later. They hold for
    a moment, then close in.

## How it learns

- Twenty times a second (`SAMPLE`) the brain notes what the game shows, then learns where you
  actually went (`game.features()`, the 21 `INPUTS`):
  - where you are, your speed now and 0.15 s and 0.3 s ago;
  - where the shard and the Oracle are;
  - how close the bullets would come if you went each of eight ways (`room()`).
- 0.9 s later the row gets its target: how far you ended up from the straight-line guess (your speed
  carried on) 0.3, 0.6 and 0.9 s on (the 6 `OUTPUTS`). The network learns the swerve, not the
  position, so it starts from the straight line.
- The network is `21 → 24 → 16 → 6` (tanh, Adam, `SPEC` in `brain.js`). The window takes sixty
  training steps a second of real time while you play (about half a millisecond each, whatever the
  display's frame rate).
- Each step is a random batch of the last 6,000 rows (five minutes of play, `RING`), so it follows
  your habits as they change. The rows also go to the model, so the builder shows them.
- **When it aims with the network:** it scores both guesses on every row: how far off each was 0.6 s
  on, and whether it landed within 40 units ("read" you).
  - It aims with the network once there are 240 rows and the network's error over the last 8 s is
    under 95% of the straight line's.
  - It goes back to the straight line when the error rises above 102%, so you can shake it off.
  - The arena says "it reads you now" and "you shook it off" when that changes.
- A creature-of-habit bot is read in about 15 s of play: `debug-second-guess.mjs` shows the
  network's error at about 60% of the straight line's.

## The pilot

`pilot.js` is a second network that flies the ship, an `nn.agent` (deep Q-learning; see
[nn.md](../api/nn.md)).
- **Decisions:** every 0.1 s (`DECIDE`) it senses the game and picks one of nine moves: stay, or one
  of the eight ways at full speed. It holds the move until the next decision.
- **What it senses** (`inputsFor`, `senses`, 25 inputs):
  - where it is and how it moves;
  - where the Oracle is (its x within ±240 units, `AIM`) and where the shard is;
  - how long it's safe for after a hit;
  - how much room each move has: how close the bullets would come over the next 0.4 s
    (`game.roomStill()`, `game.room()`);
  - where the Oracle's last aimed bolt is headed, and where its foresight ring will close, with the
    time left for each. A player sees both on screen.
- **What it earns** (`REWARD`):
  - Damage to the Oracle pays 0.03 per point of its health; a shard pays 0.1; a win pays 2.
  - Being under the Oracle, where its shots hit, pays 0.03 each decision (`aligned`).
  - Each hit costs 1, and bullets closing in (closer than 40 units if it stayed put) cost up to 0.05.
    With 0.1 it became a better dodger that hid at the bottom for a long while, out of the Oracle's
    reach and its own.
- **Episodes:** a won or lost run ends its episode. A run cut short is truncated, so its end isn't
  learned as an end. That covers the 3-minute limit (`MAX_RUN`), Stop, switching to You, and
  closing the window.
- **Learning:** each decision goes into a replay memory of 50,000 with what it earned and what came
  next. After 1,000 decisions the agent learns from one random batch of 32 per decision. Random moves
  fall from all of them to 3% over its first 50,000 decisions.
- **The network** is `25 → 32 → 9` (ReLU, Adam, lr 0.001, γ 0.96, a target network synced every
  1,000 steps; `SPEC` in `pilot.js`).
- **The Oracle learns the pilot too,** with its own brain ("The Oracle, reading the pilot"). The
  pilot's hours of play don't overwrite what it knows about you, and it aims at the pilot with its
  network once that reads the pilot better than a straight line.
  - The Oracle trains sixty steps a second of real time at every speed. At 4× and Max the pilot gets
    more practice for each lesson the Oracle takes.
- **Speeds:** 1×, 4× and Max. Max plays as much as fits in 10 ms a frame (`MAX_BUDGET`), about 900
  decisions a second (90 s of play per second), and the next run starts at once.
  - At 4× and Max there are no sounds and only the main sparks, as calm as with reduced motion.
- **How it goes** (`debug-second-guess-pilot.mjs`, against an Oracle learning at Max's rate):
  - It dodges after about 20,000 decisions (about half a minute at Max).
  - From about 50,000 (a minute at Max) it goes for the Oracle and takes about two thirds of its
    health, in runs of under a minute.
  - Wins are rare: the Oracle learns its habits, so a pilot that does the same thing in the same
    place gets read. With the older rewards and fewer senses it won 3 runs in 10 against an Oracle
    that never learned.
- **Watching it:** with Show its guess, rays from the ship show the room each way (red where a bullet
  would come close), and a chevron the move it chose (a ring: stay). The HUD says "Pilot · 4× · 12%
  random moves" at the bottom right.

## The window

- **Toolbar:** Play / Pause, You | Pilot, the pilot's speed (1×, 4×, Max), Show its guess, Sound, a
  pill for how it aims (straight line, learning, reading you or the pilot), Show network (the
  Oracle's, or the pilot's while it flies), and the side panel. In a narrow window the buttons keep
  only their icons.
- **Arena:** the HUD (shields, the Oracle's health and phase, score, time, triple-shot meter) and how
  it aims, bottom left.
  - With Show its guess, the straight-line guess is a dashed amber line.
  - The network's guess is a dotted pink curve, with a ghost ship 0.6 s ahead.
  - The Oracle's eye turns pink when it aims with the network.
- **Side panel:**
  - The Oracle: what it's doing, and how often each guess reads you over the last 8 s.
  - A chart of both, run by run.
  - Its brain: how long it has watched you, the rows it learns from, training steps, network size;
    Show network and Forget me (asks "Sure?" first).
  - Your runs: count, wins, best score and the last run.
  - The Pilot: a line about it, how many runs it has flown and won, and Let it fly.
  - How it works.
- **Side panel while the pilot flies:** the Pilot comes first:
  - what it's doing (trying random moves, learning what pays, flying on what it learned, or
    remembering how to fly);
  - a chart of how much of the Oracle's health it took each run (green dots are wins), with the
    average of the last ten;
  - runs, wins, how long it has flown, the moves it chose, its share of random moves, network size;
  - Show network and Start over (asks "Sure?" first).
  - Then the Oracle and its brain for the pilot (Forget it), and how the pilot works.
- **Switching:** Pilot ends your run and takes off at once; You ends the pilot's run and shows your
  title card. Between runs at 1× a toast says how the pilot's run went.
- **Result card:** "You outguessed it", "It read you" (a network-aimed bolt hit you) or "Shot down".
  It shows the score, time, the Oracle's health left, and how often its guesses landed near you
  against a straight line's.
- **Pausing:** your run pauses when the window loses focus or the tab is hidden. The pilot flies on
  (the browser stops drawing a hidden tab, so it waits there). Pausing the pilot and Stop go back to
  its title card.
- **Look:** the window is glass and follows the appearance, but the arena is always dark.
  `prefers-reduced-motion` turns off screen shake and flashes.
- **Frame rate:** off play (the title's demo, a pause, the card) it draws at 20 to 30 frames a second.

## Saving

- Three networks are kept in `~/.local/share/second-guess/`:
  - `oracle.nn.json`: the Oracle's brain for you;
  - `oracle-pilot.nn.json`: its brain for the pilot;
  - `pilot.nn.json`: the pilot (an agent file: `nn.load` gives it back as an agent, with how far
    along its random moves it was).
- They're saved after each of your runs, when the pilot stops or pauses, every 30 s of play, and when
  the window closes (hot exit included). They come back the next time the game opens, with the same
  guesses and moves.
- The pilot's replay memory isn't saved: a loaded pilot gathers 1,000 decisions before it learns
  again, and the panel says it "remembers how to fly" meanwhile.
- Rows aren't saved, so a loaded brain fills its window again (12 s of play) before it may aim with
  its network. The panel says it "remembers you" meanwhile.
- `state.json` beside them holds your runs (the last 200), the best score, how long it has watched
  you, the toggles, You | Pilot and the speed. It also holds the pilot's runs (the last 200, each with
  how it ended, the Oracle's health left, hits and what it earned), with its run and win counts and
  how long it has flown. While the pilot flies at Max, state.json is written at most every 4 s.
- A saved brain that doesn't have the game's inputs and outputs is replaced by a new one, and a toast
  says so. The file is a normal `.nn.json`, so it also opens in the builder.
- **Forget me** gives it new weights and no rows, and resets how long it has watched. Your runs stay.
  **Forget it** does the same for its brain for the pilot.
- **Start over** gives the pilot new weights, an empty memory and random moves again, and clears its
  runs.

## Tests

- `testing/unit/second-guess.test.ts` (Node, the real `nn.api`):
  - the game: seeded, `features()` within `INPUTS`, `room()`, hits and safety, grazes, shards,
    phases, winning, aiming with `opts.guess`, foresight, the event cap, the bots;
  - the brain: row targets (0 for a straight glide, the swerve for a turn), no rows across runs,
    trust only when better than the line, a diverged network starting over;
  - learning the habit bot until it reads it better than a straight line;
  - a saved brain giving the same guesses; Forget me;
  - the pilot: `senses()` within `inputsFor` (bolts and foresight included), a decision every
    `STEPS` steps holding its move, each reward on its own, episodes ending (done, truncated, left
    open), `fits` and `bestMove` with a real agent, a saved pilot coming back, and learning to dodge
    with the real network (hit far less often than at random, about 10 s).
- `testing/scripts/test-second-guess.mjs` (browser, screenshots in `testing/screenshots/second-guess/`):
  - without the builder: the title, the panel and the pill say so, and Get Neural Network Builder
    opens App Manager;
  - a run: keys move the ship, Space pauses, losing focus pauses, End run;
  - the builder installed while open: the brain starts, learns in the window, and the boss aims with
    it in a run;
  - Show network opens the Oracle live, and a lost run gives the card and the saved run;
  - one window, the brain coming back after closing, G and M, Forget me, light and dark;
  - the pilot: disabled without the builder; it takes off, flies without keys and on when the window
    loses focus; 1×, 4× and Max (run after run); it learns (`trainPilot`) while the Oracle learns it
    with its own brain; Show network opens it live; pause and Stop; its network, the Oracle's brain
    for it and You | Pilot come back with the window; Start over; You again.
- `window.__sg` in the window's frame:
  - `G`, `B` (the modules), `mode()`, `game()`, `demo()`, `brain()`, `model()`, `nn()`, `state()`,
    `result()`, `sound()`;
  - `start()`, `pause()`, `resume()`, `end()`, `save()`;
  - `simulate(seconds, bot)`: plays without drawing while the brain learns, and returns its stats;
  - `bot(name | null)`: a bot steers the run;
  - `setSetting(key, value)`;
  - the pilot: `P` (pilot.js), `who()` (who flies the game in play), `pilot()`, `agent()`,
    `oracle('you' | 'pilot')` and `brainFor('you' | 'pilot')` (the Oracle's model and brain),
    `fly('you' | 'pilot')`, `speed(1 | 4 | 'max')`, and `trainPilot(seconds, oracleEvery = 12)`,
    which flies without drawing while both learn and returns their stats.
- Selectors:
  - `data-action`: `play`, `pause`, `start`, `resume`, `end-run`, `again`, `toggle-guess`,
    `toggle-sound`, `toggle-panel`, `show-network`, `show-network-side`, `forget`, `show-pilot`,
    `reset-pilot`, `let-it-fly`, `install-builder`, `install-builder-side`;
  - `data-flyer` (`you`, `pilot`) and `data-speed` (`1`, `4`, `max`), with `aria-pressed`;
  - `data-role`: `title`, `paused`, `result`, `status`, `aim-pill`, `reads-net`, `reads-line`,
    `reads-chart`, `rows`, `steps`, `size`, `watched-for`, `runs-count`, `wins`, `best`, `watched`,
    `game`, `pilot`, `pilot-status`, `pilot-chart`, `pilot-runs`, `pilot-wins`, `pilot-flown`,
    `pilot-moves`, `pilot-explore`, `pilot-size`, `pilot-summary`.
- `node testing/scripts/debug-second-guess.mjs [habit|random|hunter] [seconds] [--no-brain]
  [--train N] [--every S] [--react S]` plays it in Node with a bot. It prints each run and how well
  each guess reads the bot; `--every` adds the running scores every S seconds, and `--react` makes the
  bot decide only every S seconds, like a person.
- `node testing/scripts/debug-second-guess-pilot.mjs [decisions] [--oracle] [--train N] [--seed N]
  [--every N] [--decide S] [--set key=value] [--reward key=value]` trains the pilot in Node with the
  real `nn.api`, as the window does. It prints its runs as it learns, with greedy runs (its best moves)
  on fixed seeds. `--oracle` makes the Oracle learn the pilot at `--train` steps a second of play (60
  is the window's rate at 1×, about 1 at Max). `--set` and `--reward` change `SPEC` and `REWARD`.
- `node testing/scripts/debug-second-guess-pilot-speed.mjs` times a game step, `senses()`, the
  agent's `act`, `q` and `learn`.
- `node testing/scripts/debug-second-guess-ui.mjs [port] [dark|light] [bot]` plays each phase in the
  browser for screenshots (`debug-*.png`). It also reports whether the game keeps real time while it
  trains.

## Balance

Tuned with the bots (the constants are at the top of `game.js`):
- The hunter bot, deciding only every 0.1–0.2 s, wins about half its fights. It loses the rest close,
  with the Oracle at 1–16%, in 60–95 s fights.
- The creature of habit is read quickly and lasts 40–60 s.
