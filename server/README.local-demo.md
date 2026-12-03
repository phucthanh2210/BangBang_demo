# Local demo server

This is a loopback-only mock backend for previewing the decompiled client. It serves files from `server/public`, supports local registration and password-checked login, and persists per-account lobby, quest, PVE, event, inventory, and currency data.

## Run

From PowerShell:

```powershell
cd C:\Users\ADMIN\OneDrive\Documents\ChatGPT\Demo_BangBang\BangBang_demo\server
node server.js
```

Keep this terminal open. In the already-open Godot client, click **CHƯA CÓ TÀI KHOẢN? ĐĂNG KÝ NGAY**. Register with a 4–20 character username (`a-z`, `0-9`, `_`), a password of 6–64 characters, repeat the password, and enter the CAPTCHA shown in the image (`1234`). Registration automatically logs in. Later, use the same username and password with **ĐĂNG NHẬP & VÀO GAME**. Passwords are stored as salted scrypt hashes; they are never stored in plain text or logged. One-use auth tokens expire after five minutes; gate sessions expire after one hour and remain in memory only.

Run the isolated local smoke test from the repository root with `node --test server/test-local-demo.js`. It starts a temporary server on an available loopback port, creates throwaway data under the OS temp directory, checks HTTP/auth/WebSocket flows through a scripted battle, restarts the server to check persistence and the sign-in milestone, then removes the temporary data.

Demo account and character state is saved in `server/data/profiles.json`. The file stores salted password hashes (never plaintext), character state, tank roster, helper inventory, quests, PVE city progress/records, sign-in event state, currencies, and rewards. It is local and ignored by Git. Use the same username/password after restarting the server to load the same demo profile. The `demo1` account receives the client catalog tank roster at level 6 and the highest-level helper template on its next world entry.

## Scope

This mock is for local UI and protocol-flow inspection. Quest catalog entries load from client data, online time advances the daily online quest, and the PVE city catalog is unlocked. PvE, boss, casual, entertainment, and ladder demo flows open the client's tank-pick screen before entering the client battle scene. On battle start, the server sends the selected tank actor at the map's team spawn point, the tank's level and appearance, and the four client skill slots so the actor, HUD, skill icons, and skill animations can render. Tank selection and equipped halo are saved in the profile. Blue and purple halo previews use the matching animation sheets already bundled with the client; the green halo option is hidden because this checkout has no green halo artwork. Fire and skill requests are echoed through the client protocol so its bundled projectile and skill effects play. Encounters grant a scripted clear after 90 seconds (or 12 registered attack/skill actions) with a persistent reward and the existing result screen. Sweep requests also simulate a clear. Sign-in, milestone rewards, a scripted boss encounter, shop catalogs/purchases, item conversions, activity listings, league listing, and two one-time redeem codes (`BANGBANG`, `DEMO2026`) have local demo behavior. Shop costs 500 silver per item. These are local approximations, not the original server's rules or economy.

The client bundle includes tank art under `server/public/godot/a/l/t/`; the server serves it at `/godot/a/l/t/`. Failed portraits and halo effects now request a scene redraw after asynchronous assets finish loading, and transient halo-effect failures can be retried after a cooldown. If profile data cannot be read, the server stops rather than silently starting with an empty account list; back up `server/data/profiles.json` before repairing it. If an image remains blank, check Godot Output for its exact failed URL and confirm the server process serving port 8080 is this updated checkout.

Authoritative real-time combat, enemy AI and damage, multiplayer room synchronization, real matchmaking, boss damage mechanics, team creation and tournament enrollment, many event-specific claim flows, and original reward balance remain unimplemented. Choose the active helper from the existing Helper screen before entering a battle; the server persists it and includes it in battle data. PvE uses the actual client map, HUD, tank, bundled fire/skill effects and result assets, but the scripted clear does not simulate enemy combat rules. Demo arena queues launch a solo client battle and do not connect other players. Boss mode likewise reduces stored boss HP on a timer/attack counter and is not a complete boss fight. The CAPTCHA is fixed to `1234` and is only a convenience for local inspection; registration is not secure enough for public hosting. Keep the server bound to `127.0.0.1`; do not expose port 8080 to the internet or reuse a real password.

The protocol schema is loaded from the neighboring decompiled client at startup, so run the server from this checkout with `client_godot` present.
