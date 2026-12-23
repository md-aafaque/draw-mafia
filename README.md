# Draw Mafia

[![CI](https://github.com/md-aafaque/draw-mafia/actions/workflows/ci.yml/badge.svg)](https://github.com/md-aafaque/draw-mafia/actions/workflows/ci.yml)

A drawing game with a liar in it. Everyone adds a few lines to the same drawing of a secret word, but one player, the imposter, doesn't know the word and has to bluff. Then you talk it over, vote, and find out who it was.

It runs in the browser and needs no account. The server is Node.js with Express and Socket.IO. The client is plain JavaScript and a canvas.

**Play: https://draw-mafia.onrender.com** (the first load can take up to a minute while the free server wakes up)

![A round with four players. Three of them draw a rocket, the fourth adds wheels. They discuss it in the chat, vote for the fourth player, and win.](docs/round.gif)

## How a round works

1. **Roles.** One player is secretly the imposter. Everyone else is an artist and sees the word. The imposter only sees how long it is.
2. **Drawing.** Players take turns on one shared canvas, 15 seconds each, twice around.
3. **Discussion.** One minute of chat. Whose lines looked wrong?
4. **Voting.** Vote for a player or skip. Someone goes out only if they get the most votes, and more votes than there are skips. During the vote, the imposter can risk one "snipe": name the word and win on the spot.
5. **Reveal.**
   - The imposter is voted out: they get one guess at the word. If it's right they steal the win, otherwise the artists win.
   - An artist is voted out: they can only watch from now on, and the next round starts with the same word and the same imposter.
   - Nobody is voted out: on to the next round.

The imposter also wins by getting through the last round, or when too few artists are left.

| What happens | Points |
| --- | --- |
| The imposter is caught and guesses wrong | 100 for each artist |
| The imposter names the word | 250 for the imposter |
| The imposter gets through a round | 150 for the imposter |
| You vote for an artist | 50 off |

## How to play

1. Enter your name, click **Create Room**, and send the six-digit code to your friends.
2. They enter their name and the code, click **Join**, and then **Ready**.
3. When everyone is ready, the host starts the game.

You need 3 to 8 players. It works on phones, tablets and computers. If you refresh the page or lose the connection, you get your seat back, as long as you return within 30 seconds during a game or two minutes in the lobby.

The host can change the times, the number of rounds and the word category, and also:

- **Blind Imposter:** the imposter gets a similar word, such as "lion" instead of "cat", and isn't told. Nobody gets to guess the word in this mode.
- **Two imposters**, with 6 or more players.
- **Reveal After Turn:** the others see your lines only when your turn is over.
- **Persist Drawings:** the canvas isn't cleared between rounds.

<p align="center">
  <img src="docs/lobby.png" width="42%" alt="The lobby with four players, the game settings and the chat">
  <img src="docs/guess.png" width="42%" alt="A caught imposter has 15 seconds to guess the word">
  <img src="docs/phone.png" width="12%" alt="The game on a phone">
</p>

## Architecture

The server runs the game. A browser only reports what its player did, such as `cast-vote` or `done-drawing`. The server checks it, updates the game, and tells each player what they are allowed to know. The imposter's browser isn't sent the word until the game is over, so there is nothing to find in the developer tools.

| File | What it does |
| --- | --- |
| `server.js` | Serves the client and starts Socket.IO |
| `src/SocketHandler.js` | Receives every event: rate limits, seats and rooms |
| `src/validate.js` | Checks each payload and copies only the fields it knows |
| `src/RoomManager.js` | Rooms, players, seat tokens, the host and scores |
| `src/GameEngine.js` | The game: phases, turns, votes and points |
| `src/WordBank.js` | Picks the words from `words.json` |
| `public/` | The client, without a build step |

### Life of a room

```mermaid
stateDiagram-v2
    [*] --> Lobby: create-room
    Lobby --> Roles: start-game
    Roles --> Drawing
    Drawing --> Discussion: everyone has drawn
    Discussion --> Voting
    Voting --> Guess: imposter voted out
    Voting --> Results: artist or nobody voted out
    Guess --> Results
    Results --> Roles: next round
    Results --> Scores: game over
    Scores --> Lobby: play again
    Lobby --> [*]: everyone left
```

A room exists only in memory. It is deleted when the last player leaves, or when nobody has used its lobby for 30 minutes.

Each player gets a random seat token. When a connection drops, the server holds the seat for a while, and the browser shows the token when it connects again. The server then replays the current phase to that player: their role, the drawing so far, the votes, the chat and the time left. If the player doesn't return, the game goes on without them, unless that leaves no imposter or too few artists.

### One round, event by event

```mermaid
sequenceDiagram
    participant A as Artists
    participant S as Server
    participant I as Imposter

    Note over A,I: Lobby
    A->>S: create-room
    S-->>A: room-created (room code, seat token)
    I->>S: join-room (room code)
    S-->>I: room-joined (seat token)
    S-->>A: player-joined
    I->>S: toggle-ready
    A->>S: start-game (host only)

    Note over A,I: Roles
    S-->>A: role-assigned (the word)
    S-->>I: role-assigned (only its length)

    Note over A,I: Drawing
    loop every turn
        S-->>A: turn-started
        S-->>I: turn-started
        A->>S: draw-start, draw-points, draw-end
        S-->>I: the same, as it happens
        A->>S: draw (the finished stroke)
        A->>S: done-drawing, or the time runs out
    end

    Note over A,I: Discussion and voting
    A->>S: chat-message, cast-vote
    I->>S: chat-message, cast-vote
    S-->>A: vote-results
    S-->>I: vote-results

    alt imposter voted out
        S-->>I: phase-changed (word-guess)
        I->>S: guess-word
        S-->>A: round-results (word, imposter, points)
        S-->>I: round-results (word, imposter, points)
    else artist or nobody voted out
        S-->>A: round-results (votes only)
        S-->>I: round-results (votes only)
        Note over A,I: Next round, same word and imposter
    end
```

### Strokes

Points are stored as fractions of the canvas, so a line looks the same on a phone and on a large screen.

While you draw, the browser sends the new points about 33 times a second, and the server passes them on to everyone else. When you lift the pen, the browser sends the whole stroke once more. That is the copy the server keeps. Undo removes it, and players who reconnect receive it. If the time runs out in the middle of a stroke, the server still accepts it for one second.

Strokes, messages and the canvas have size limits, and each connection has rate limits for drawing and chat. They are all in `src/constants.js`.

### Words

There are 160 words in five categories, and 88 pairs of similar words for Blind Imposter. The server picks at random and remembers what a room has already had, so no word returns until all of them have been used. For a pair, chance decides which word the artists get.

## Run it locally

You need Node.js 22 or newer.

```sh
git clone https://github.com/md-aafaque/draw-mafia.git
cd draw-mafia
npm install
npm start
```

Open http://localhost:3000 in three new tabs. Each tab is its own player. `npm run dev` restarts the server when a file changes, and the `PORT` variable sets another port.

## Tests

```sh
npm test
```

The tests use Node's built-in runner and take a few seconds. Unit tests cover the engine, rooms, words, validation and rate limits. Integration tests start the real server and connect Socket.IO clients. They play a full round with four players and a full game with twelve, refresh in the middle of a turn, and send broken and oversized messages.

GitHub Actions runs them on Node.js 22, 24 and 26 for every pull request.

## Deployment

`render.yaml` describes a free web service on [Render](https://render.com). In the Render dashboard, choose **New > Blueprint** and pick the repository. There is no database, and nothing else to set up.

Any host that runs Node.js works too. Use a single instance, because the rooms live in its memory.

## Limitations

- A restart or a new deployment ends every running game and clears the scores.
- Render's free plan puts the server to sleep after 15 minutes without visitors.
- There are no accounts. Scores belong to a name, so two people who use the same name share them.
- A room holds 8 players. The server can handle 12, but the lobby has no setting for it yet.
- Rate limits count per connection. They stop accidents and simple spam, not a determined attacker.

The original plan is in [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md) and [IMPLEMENTATION_PHASES.md](IMPLEMENTATION_PHASES.md). The game has moved on since, so where they differ, trust this file and the code.
