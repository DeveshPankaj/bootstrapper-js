# Agent Arcade

Three small games, each played by an agent that starts knowing nothing and learns from its rewards
(deep Q-learning). Each agent's brain is a Neural Network Builder network, made through the
[interface for other apps](../api/nn.md). Show network opens the brain that's playing in the
builder, live. Change it there and the agent goes on learning with the change.

Files: `docs/public/mount/opt/apps/agent-arcade/main.js` (the window, React through `execString`)
and `games.js` (the games: pure and seeded, no drawing). Command `ui.agent-arcade`, registry id
`agent-arcade`, category AI. It's a registry app, and needs Neural Network Builder (`nn-builder`).

## The games

| Game | It sees | It can | Rewards |
|---|---|---|---|
| Paddle | ball x, y, dx, dy; paddle x; ball − paddle (all −1…1) | left, stay, right | +1 per return, −1 for a miss, a little for closing in on a falling ball; 2500 ticks at most |
| Worm | danger ahead / left / right; its heading; where the food is (0 or 1 each) | turn left, straight, turn right | +1 per bite, −1 for a crash, −0.5 for starving; a little for moving towards the food |
| Racer | five distance sensors (0…1) | left, straight, right | the distance driven around the track, −1 for leaving it; 3000 ticks at most |

A game is `{ inputs: [{ name, min, max }], actions, reset(), observe(), step(action) → { reward,
done, truncated?, event? }, score, best, ticks, view() }`. `AGENT_SETTINGS` in `games.js` holds each
agent's settings (hidden layer, gamma, exploration schedule, …), tuned with
`testing/scripts/debug-nn-agent.mjs`.

## The window

- **Toolbar:** the game; Play / Pause (also Space); Train or Watch; in Watch, the speed (Slow /
  Normal / Fast); Show network.
  - **Train** plays as many moves as fit in about 12 ms of each frame, exploring less as it learns.
  - **Watch** plays its best on a separate game, at the game's own speed, without exploring or
    learning (`agent.training = false`).
- **Stage:** the game, its status (gathering experience, learning and how much it explores, or
  watching) and the current game's score. An untrained agent shows a Train button.
  - When an edit in the builder leaves the network without a working output (its connections
    deleted, say), the status turns red and gives the builder's reason. Until it's fixed there
    (⌘Z undoes), the agent moves at random and doesn't learn. Reset keeps the network, so it
    doesn't help. The status follows builder edits while the game is paused too.
- **Side panel:**
  - Agent: exploration, moves, games, remembered moves, moves a second.
  - Score: a dot per game and the average of the last 20, with the best game. Hover a dot for its
    game.
  - Brain: its size; Show network, Save…, Load… and Reset (asks "Sure?" first).
  - What the agent sees and can do.
- **Without Neural Network Builder** the window says so and offers Get Neural Network Builder (App
  Manager, filtered to it). It starts by itself once the builder is installed.

## Brains

- Each game's brain is kept in `~/.local/share/agent-arcade/<game>.nn.json`: when the window closes,
  and every 30 s while training. `state.json` beside them holds the last game, the watch speed and
  each game's scores. All of it comes back the next time the arcade opens.
- **Save…** and **Load…** use the system file dialog. The file is a normal `.nn.json` from the
  interface, so it opens in the builder too.
  - A loaded brain must have the game's inputs and actions. A brain for another game is refused,
    naming its game.
  - A loaded brain starts a new score history: the scores belonged to the brain that was there.
- **Reset** starts a brain that knows nothing.
- An agent's replay memory isn't saved. A loaded or restored agent fills it again, then learns (500
  moves).

## Tests

- `testing/scripts/test-nn-api.mjs`, from "Agent Arcade without Neural Network Builder" on:
  - without the builder, then after it's installed;
  - Train makes its best play better;
  - Show network follows it live, and an edit in the builder shows in the arcade;
  - an edit that leaves no working output shows in the status (and learning stops) until an undo,
    also while paused;
  - Watch, Save / Reset / Load, a brain for another game refused, every game runs;
  - the brain coming back after the window closes, one window.
  - Screenshots go to `testing/screenshots/nn-api/`.
- `window.__arcade` in the window's frame: `nn()`, `slot()`, `game()`, `mode()`, `running()`,
  `train(n)` (n moves, returns the agent's stats), `greedy(games)` (its best play's mean score on
  fresh games), `select(id)`, `setMode(m)`, `setRunning(b)`, `save()`.
- Selectors: `data-game`, `data-mode`, `data-speed`, `data-action` (`play`, `pause`, `start`,
  `show-network`, `save-brain`, `load-brain`, `reset`, `install-builder`, `retry`) and `data-role`
  (`status`, `moves`, `episodes`, `epsilon`, `average`, `best`, `brain-size`, `intro`, `missing`,
  `score-chart`, `game`).
- `node testing/scripts/debug-nn-agent.mjs [paddle|worm|racer|all] [steps] [--seed N] [--set
  key=value …]` trains the same agents in Node and prints how they play before and after.
