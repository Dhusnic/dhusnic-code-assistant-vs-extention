INFRAON CODE ASSISTANT 0.38.2 - INSTALL OR UPDATE (Linux: Ubuntu, Debian, Mint, Fedora, RHEL,
Rocky, Alma, CentOS, openSUSE, Arch, Manjaro and others)

First install
1. Extract the zip (right-click -> Extract Here, or: unzip InfraonCodeAssistant-Linux-Installer-0.37.1.zip -d infraon).
2. Open a terminal in the extracted folder (right-click -> Open in Terminal) and run:
       bash install.sh
   (Or double-click  Install-InfraonAssistant.sh  if your file manager offers "Run as a Program".)
3. If VS Code is not installed you may be asked for your Linux password (sudo) so it can be installed.
4. Paste your API key when asked (typing is hidden), press Enter.
5. VS Code opens. Click the "Infraon Assistant" icon in the left activity bar.

Update (already installed)
1. Extract the new zip and run  bash install.sh  again.
2. Nothing is asked: the installer sees the installed version, updates it, and keeps your
   saved API key and settings.
3. If VS Code was open, press Ctrl+Shift+P -> "Developer: Reload Window" once.

Change your API key
- In VS Code: Ctrl+Shift+P -> "Infraon Assistant: Set API Key", or
- In a terminal:  bash install.sh --reset-key

What the installer does
- Uses the VS Code you already have: the .deb/.rpm package, Snap, Flatpak, or a tarball install.
- Installs Visual Studio Code if you do not have it (the only dependency), the right way for your
  distribution: Microsoft's official repository with apt (Ubuntu, Debian, Mint), dnf/yum (Fedora,
  RHEL, Rocky, Alma, CentOS) or zypper (openSUSE); the AUR package with yay/paru on Arch; Snap; or,
  without admin rights, the official download unpacked into ~/.local (Intel/AMD and ARM).
- Installs or updates the Infraon Code Assistant extension.
- First install only: checks your key against the Infraon LLM gateway, then stores it in VS Code's
  encrypted storage. This needs a desktop keyring (GNOME Keyring or KWallet), which standard
  desktops already have.

New in 0.38.2: the model picker's Auto entry sizes up each request and sends it to the model that fits it
(fast for quick questions, strong for builds and hard bugs, standard for the rest), with failover when a
model errors out and a different reviewer model for self-review. Attachments are handled by capability:
images are OCR'd locally and a vision model is added when it can add something, and audio you attach is
transcribed through the gateway. Sub-agents can now work as a team: they see each other, wait for work
they depend on, read each other's reports and message each other, and file ownership stops two agents
from editing the same file at once. No settings change.

New in 0.37.1: every request is about 4k characters smaller (the system prompt and tool list leave out
parts the request cannot use), so chats use fewer tokens. No settings change.

New in 0.37.0: fewer tokens in long chats (about 5% less input by default; the optional
clearOldToolResults setting saves about 21%), and shell commands you can copy, re-run and read in full
- Commands the agent runs now show as a box with the command (IN) and a preview of its output (OUT).
- Hover the box to copy the command, or to run it again yourself in a VS Code terminal (local
  commands only; commands on remote servers can be copied).
- Click the box to open the complete output in an editor tab.

New in 0.34.0: updates in the sidebar, with clear errors
- New Updates section in the Infraon sidebar: your version, whether an update is available, when it
  last checked, and buttons to Check now, Install and Reload.
- When an update check fails, it says what went wrong in plain words (server not set up, server not
  found, certificate not trusted, VPN or network down, damaged download, VS Code too old, ...) and
  offers the fix: for example a button that opens the exact setting that is missing.

New in 0.33.0: bug fixes start with the real cause
- When you ask the agent to fix a bug ("fix the crash on save", a pasted error, "X is not working",
  /fix), it now has to find and prove the cause before it may change your code. It reads the code,
  reproduces the bug with a failing test or a small script, and records the cause with file:line
  evidence. The assistant checks that evidence, not just the agent's word for it.
- If the agent is unsure, it asks you first. After the fix, the reproduction must pass before the
  agent may say it is done.
- Test files and repro scripts can be written at any time. Lint and formatting clean-ups are not
  affected. Turn it off with the setting infraonAssistant.diagnoseFirst = off.

New in 0.32.0: the agent manages files and folders, and takes screenshots
- New file tools: create folders, move or rename, copy and delete files and folders, and look up
  a file's size, line count and date. Every change asks for approval like an edit and can be
  undone with the session's rewind. The workspace folder itself and .git are never touched.
- "List folder" can now show the whole folder tree a few levels deep.
- New screenshot tool: the whole screen, the window in front (VS Code), any window by its title
  (Windows only), or part of the screen. It asks for approval first, and the agent can describe
  what it sees (for example "is an error shown?"). The QA tester agent can use it too.

New in 0.31.5: long conversations stay on track
- Compaction now counts the whole request (instructions and tools too), so it starts in time on
  models with a small context window instead of failing with "context length exceeded".
- One long request with many steps is compacted too: its earlier steps are summarized, while your
  request and the latest steps are kept word for word.
- Each new summary builds on the previous one in full, so goals and rules you gave early in a long
  chat are not lost after several compactions. A summary that was cut off is never used.

New in 0.31.4: skills are used automatically when they clearly fit
- You do not have to name a skill. When your request clearly is the kind of work a skill covers
  (for example "write the release notes as a Word document"), the agent loads that skill by itself
  and follows it. You see a "Using skill: ..." step in the chat when that happens.
- It only does this for a clear match, not for requests that are merely related.

New in 0.31.3: use a skill anywhere in your message
- Type / anywhere in the message box (at the start or after a space) to pick a skill from the list.
- A skill named in the middle of a sentence now runs too, for example:
    please /code-review the login changes and then /simplify them
  The rest of your message is what the skill works on.

New in 0.31.2: find your messages faster, and no more endless repeats
- Press the Up arrow in the message box to bring back a message you sent before (Down goes forward
  again). Nothing is sent until you press Enter, so you can change it first.
- The clock button at the top of a session lists every message you sent, with its time. Click one
  (or type to filter) and the chat scrolls straight to it.
- Successful file edits show a pen icon instead of a tick, so changes stand out from reads.
- When the model keeps repeating the same tool call after two reminders, the call is no longer run,
  and the agent stops and tells you, instead of looping until it runs out of steps.

New in 0.31.1: clearer chat and a working Compact button
- Your message now stays pinned at the top of the chat while you scroll through that turn's work.
- The agent's replies, tool calls and approvals hang off a timeline with a status dot for each step
  (running, done, failed, waiting for you).
- Compact (the context ring, or /compact) now also works while the agent is busy: it runs before the
  agent's next step instead of showing an error.

New in 0.31.0: developer-workflow skills
- /code-review reviews your changes for bugs, /simplify cleans them up, /security-review checks them for
  security problems. /init writes the project notes file, /run starts the app and checks a change works.
- /pr-creation raises an Azure DevOps pull request (needs the az command line). /dataviz helps with
  charts. /update-config changes Infraon Assistant settings safely.
- All run locally through the Infraon gateway only. Turn one off with infraonAssistant.disabledBuiltinSkills.

New in 0.30.0: built-in skills for Office and PDF files
- Ask for a Word document, Excel workbook, PowerPoint deck or PDF and the agent creates, reads or
  edits it, then renders the pages and checks the layout itself (skills: docx, xlsx, pptx, pdf).
- skill-creator helps you write and test your own skills; import-memory brings your preferences over
  from ChatGPT or another assistant.
- These skills use Python, LibreOffice and Node on your machine. Ctrl+Shift+P -> "Infraon Assistant:
  Check Skill Requirements" lists what is missing and how to install it; the agent tells you too.
- Everything runs locally and through the Infraon gateway only.
- Turn a skill off with the setting infraonAssistant.disabledBuiltinSkills, or copy it to your own
  skills (Skills manager) to change it.

New in 0.29.0: more reliable - live status line, model health check, task list at Max effort,
sub-package type checks, faster fix rounds, better inline completions.

New in 0.28.0: fewer mistakes - errors after each edit are fixed at once, loop detection, self-review
at High/Max effort, a project map, clearer test failures.

New in 0.27.0: testing toolkit (/qa), browser and API testing, Generate Tests, Add Documentation,
a commit-message button in Source Control, and search_code.

Automatic updates (since 0.26.0)
- New versions are published on the Infraon gateway server and the assistant installs them by itself
  (checked at start-up and every 4 hours).
  When one is installed you are asked to reload the window; it never interrupts a running agent.
- Check right away: Ctrl+Shift+P -> "Infraon Assistant: Check for Updates".
- Every update is signed and verified before it is installed. Prefer to be asked first? Set
  infraonAssistant.autoUpdate to false.

Notes
- Do NOT install the .vsix file by hand. Always run bash install.sh.
- Be on the office network / VPN so the gateway (172.16.48.75) is reachable.
