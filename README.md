# Credit Clash

A live multiplayer, Kahoot-style quiz game that teaches financial literacy. Every player starts with a credit score of 600. Answer questions correctly to climb toward 850. The player with the highest credit score at the end wins.

## Features

- A host creates a game and shares a 6-digit PIN, and players join from any browser
- Live leaderboard with rank changes and answer streaks
- Custom questions: up to 50 per game, 2 to 4 answers each, 5 to 120 seconds per question
- An explanation is shown after every question so players learn why an answer is right
- Optional question shuffling and up to 150 players per game
- Credit scores stay between 300 and 850, like real credit scores

## How to run

Requires Node.js 18 or newer. There are no dependencies to install.

1. Clone this repository
2. Run npm start in the project folder
3. Open http://localhost:3000 in your browser

## How it works

A small Node.js HTTP server pushes live game state to the host and the players using Server-Sent Events. Each game moves through these phases: lobby, countdown, question, reveal, leaderboard, and final results. Ties on the leaderboard are broken by correct answers, then by total answer time.

## Built with

- Node.js (no external packages)
- HTML, CSS, and JavaScript
- Server-Sent Events for real-time updates
- Built with AI assistance (vibe coded with Claude)

## License

MIT
