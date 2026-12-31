# bishMED

A medicine tracker in the Bishmas colours: log each dose, see what's due next and when you can eat, and get reminders on your phone.

Open it at https://perhamface.github.io/bishmed/ and add it to your Home screen from the browser menu.

## What it does

- **Today:** the next dose in large type with a Took it button, whether you can eat now and until when, a 24-hour ribbon of no-food windows, today's doses, and your streak.
- **As needed:** painkillers and other medicines you take now and then. Log one from Today in a tap, see when you last took it and how many in the last 24 hours, and set your own gap and daily maximum from the packet or your pharmacist.
- **Plan:** the next 7 days, each dose with its no-food window.
- **Effects:** log side effects with how bad they were, when they started and notes. Each entry shows how long after a dose it started, with 14-day and 30-day patterns. Log your temperature with notes too, with a 14-day chart and a High limit you set in Settings. Under it, the last 7 days and all time each show a typical (median) temperature, the range and how many readings were high. Tap the chart or See all to scroll back through every reading. One summary of both can be shared.
- **History:** a month calendar of what was taken, with each day's doses. Past doses can be logged or corrected.
- **Meds:** name, dose, times, days, food rule (none, with food, or empty stomach with minutes before and after) and a colour.
- **Reminders:** at dose time (with Took it and In 15 min buttons), when to stop eating, when you can eat again, and a follow-up if a dose isn't logged.

## How it's built

- `index.html` is the app, `core.js` holds the schedule and no-food logic, and `sw.js` handles offline use and reminders.
- Everything you enter stays on the phone, in the browser's storage. Settings has backup and restore.
- Reminders use the `bishtv-push` Cloudflare Worker from bishTV. It only stores "wake this phone at this minute". When the wake-up arrives, `sw.js` works out what to show from the data on the phone, and books the next 7 days again.
- A no-food window runs from its minutes before the dose time to its minutes after. Once a dose is logged as taken, the window ends that many minutes after the logged time.
