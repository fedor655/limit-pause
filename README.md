# Limit Pause

Pauses your Claude Code chats before you run out of usage, and shows how much this PC spends compared to your other devices. For Windows.

![The Limit Pause window: three limits with pause thresholds, charts of speed and acceleration, spending by day, and the most expensive chats](docs/screenshot.png)

*The numbers and chats in the screenshot are made up.*

## What it does

- **Pauses at a threshold you choose.** Set a percentage for the 5-hour limit, the weekly limit and the weekly Fable limit. When usage gets there, every chat waits before its next request and resumes by itself after the reset. Subagents wait too. The Fable threshold only stops chats that use Fable.
- **Tells you why a chat is silent.** A paused chat shows the reason, the time it will resume, and a button to continue anyway.
- **Shows speed and acceleration.** See how fast each limit is being spent, hour by hour for the 5-hour limit and day by day for the weekly ones, whether you are speeding up or slowing down, and when you will reach your threshold.
- **Splits usage between this PC and your other devices.** Claude only shows the total for the account. Limit Pause estimates which part of it came from this PC.
- **Keeps a history.** See how the weekly limit was spent, day by day and week by week. Click a bar in any chart to see the messages, requests, tokens and most expensive chats behind it.

## Install

You need Windows 10 or 11, [Node.js](https://nodejs.org) 18 or newer, and Claude Code 2.1.288 or newer, in the desktop app or in a terminal, signed in with a Claude subscription.

```powershell
git clone https://github.com/fedor655/limit-pause
cd limit-pause
powershell -ExecutionPolicy Bypass -File install.ps1
```

Then open **Limit Pause** from the desktop, set the thresholds and turn the pause on. It is off until you do.

New chats use it right away. Chats that are already open are covered too, by a temporary hook that the installer adds to `~/.claude/settings.json`. At least one chat has to report the percentages, so open a new chat or type `/reload-plugins` in an open one. The window warns you if there is none.

There is no binary to download. The installer compiles the window on your PC with the C# compiler that comes with Windows.

- **Update:** run `git pull`, then `install.ps1` again. Settings and history are kept.
- **Remove:** run `uninstall.ps1`. Add `-All` to delete settings and history as well.
- **Language:** English and Russian. The installer picks one from your Windows settings, or takes `-Language en`.

## How it works

Limit Pause has two parts:

- **A Claude Code mod** runs inside every chat. After each reply it saves the limit percentages that came with it, and before the next request it waits if a threshold is reached. The Fable percentage does not come with replies, so the mod asks the Claude desktop app for its usage summary. It also does this every ten minutes while your chats are idle, so that the charts show what other devices spend. No model is involved and no usage is spent.
- **A window** shows the data and saves your settings. The pause does not depend on it, so you can close it.

Claude Code cannot load a mod into a chat that is already open. For such chats the installer adds a hook, the guard, which waits in the same way but relies on the percentages from chats that have the mod. It cannot show a message in the chat, so it opens the window when it starts a pause. Once those chats are closed, the window removes the hook. Before the change, your settings are copied to `~/.claude/limit-pause/settings.backup.json`.

If anything is missing or broken, chats keep running without a pause. They never hang because of missing data.

## How accurate it is

The account percentages are the ones Claude itself reports.

The split between devices is an estimate. The transcripts on this PC show what each request cost at API prices. Limit Pause compares that with how fast the account percentage grew, works out what 1% of the limit costs, and attributes the rest to other devices, including your phone and claude.ai. In simulations the result is usually within a quarter of the true value. For Fable it is rougher until enough readings have been collected.

While no chat is open, there are no readings. What other devices spent in that time is spread evenly over it and drawn paler.

## Privacy

Everything stays on your PC, and Limit Pause makes no network requests. It reads the transcripts in `~/.claude/projects` and the usage history kept by the Claude app. In `~/.claude/limit-pause` it stores only numbers, times, and the ids and titles of chats, never the text of your conversations.

## Good to know

- It relies on the transcript format and the mod interface of Claude Code, and both can change in an update. Tested with versions 2.1.288 and 2.1.355.
- The Fable percentage is only updated by chats in the Claude desktop app, not in a terminal.
- After a long pause the prompt cache has expired, so the first request costs more than usual.
- A weekly pause can last for days. If you close the chat or restart the PC, the paused turn is lost.
- If you use several accounts on one PC, their spending is counted together.
- Model prices (`src/usage.mjs`) and usage promotions (`src/share.mjs`) are written into the code and need an update when they change.

## Development

```powershell
node --test test/unit.test.mjs   # rules, counting, estimates
node test/e2e.mjs                # the mod in a real claude.exe with a stand-in API, spends no usage
```

To check the band that a paused chat shows, copy `src/policy.mjs` to `src/mod/hooks` and run `claude plugin test src/mod`.

| Path | What is there |
| --- | --- |
| `src/mod` | the Claude Code mod |
| `src/policy.mjs` | pause rules, shared by the mod, the guard and the window |
| `src/guard.mjs`, `src/settings.mjs` | the hook for chats that were already open, and adding it to settings |
| `src/usage.mjs` | counting requests and tokens from transcripts |
| `src/share.mjs` | the split between this PC and other devices, speed and acceleration, history of weeks |
| `src/view.mjs` | everything the window shows, as JSON |
| `src/Panel.cs`, `src/*.xaml` | the window |

## Roadmap

- **Each device on its own.** Today all other devices share one bar. The plan is to install Limit Pause on every PC and let the copies exchange their numbers, without chat titles or texts, through a shared folder such as OneDrive.

## License

[MIT](LICENSE). This is an unofficial tool. It is not affiliated with or endorsed by Anthropic. Claude is a trademark of Anthropic.
