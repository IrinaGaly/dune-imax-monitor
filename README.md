# Monitor history

Written automatically every check by the GitHub Action.

- `changes.csv`: new dates, new/removed showtimes, seats released
- `availability.csv`: free-seat ratio of every IMAX showtime at every check
- `runs.csv`: one line per check

Analyse with `node analyze.mjs` on the main branch.
