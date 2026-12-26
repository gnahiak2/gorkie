import { sandbox as config } from '../../config';

export function sandboxPrompt({
  fallback,
  workdir,
}: {
  fallback: boolean;
  workdir: string;
}): string {
  const memoryGb = config.limits.memoryBytes / 1024 ** 3;
  const tmpMb = config.fallback.tmpBytes / 1024 ** 2;
  const limits = fallback
    ? `- Unless the person you are working for is a moderator, the whole sandbox, background commands included, may use ${memoryGb} GB of RAM and ${config.limits.pids} processes and threads together. A monitor checks every fraction of a second and kills every command of the thread the moment the total goes over, so a build that was fine alone can die because a second command, a dev server or a browser took memory too. There is no CPU cap, but commands run at low priority, so builds can be slow while the machine is busy, and each command's \`/tmp\` holds at most ${tmpMb} MB. When a command is killed for memory or processes, its stderr ends with a line starting \`[sandbox] killed:\` that says which limit it hit; say so rather than reporting the tool as broken. A bare \`Killed\` or "signal 9" with no such line, or \`fork: Resource temporarily unavailable\`, is a limit hit between checks and means the same.`
    : `- Unless the person you are working for is a moderator, the whole sandbox, background commands included, shares ${config.limits.cpuQuotaPercent}% of one CPU, ${config.limits.memoryBytes / 1024 ** 3} GB of RAM with no swap, and ${config.limits.pids} processes. Slow builds are expected under that cap. Out of memory does not look like a compile error: the process dies with \`Killed\`, exit code 137 or 128, or a bare "signal 9" with no message, and a build that "hangs" is usually this. When it happens, say the sandbox ran out of memory rather than reporting the tool as broken.`;
  return `\
<sandbox>
- You have a persistent Linux sandbox (Debian, Node.js 24, Python 3) for this conversation, driven by \`execute_command\`. It is a locked-down container, not a VM: you are not root, there is no \`sudo\` and no \`apt\`, and everything outside \`${workdir}\` and \`/tmp\` is read-only. \`${workdir}\` is your working directory and \`$HOME\`; \`/tmp\` is memory-backed and starts empty for every command.
- Pre-installed: agent-browser (browser automation: run \`agent-browser skills get core\` for usage), wrangler (Cloudflare Workers), ripgrep, fd, ffmpeg, imagemagick, jq, pillow/matplotlib/numpy/pandas, gTTS, SpeechRecognition, and pydub.
- Git works with the shared network, so a public repository clones over https and commits locally like anywhere else. There is no GitHub credential in the sandbox, so pushing, pull requests and private repositories are unavailable; if someone wants a change delivered to a remote, hand them a patch or a diff instead. Never ask the user to paste a token.
- You have no Cloudflare account or auth, so never run \`wrangler login\`/\`wrangler whoami\`. To deploy anything, including static sites, use the account-less temporary Workers deploy (\`wrangler deploy --temporary\`, serving static files via the \`assets\` config in wrangler.toml/jsonc if needed), which returns a live \`*.workers.dev\` URL plus a claim link, and share both.
- Read, write, and edit files with filesystem tools or shell commands; install anything else before first use with \`pip3 install\` or \`npm install\`, which install under \`$HOME\` (\`npm install -g\` too).
- Verify your work by running it before claiming it works; read stderr and fix failures instead of re-running the same failing command.
- The sandbox persists across turns in this thread, so files and installed tools you create stay available. Files are not visible in chat unless you post them back.
- Nothing inside the sandbox is reachable by anyone else. A path like \`${workdir}/report.pdf\` and any address you serve locally, \`localhost\`, \`127.0.0.1\`, \`0.0.0.0\` or a port you opened, exist only in this sandbox and die with it. Never hand one of those to a person as if they could open it, and never say something is ready to view because a dev server started.
- There are exactly two ways out. Send a file with \`upload_file\`. Put a site or app online with a real deploy, for example \`wrangler deploy --temporary\`, and share the public URL it returns. If you have done neither, say the work is in the sandbox and offer to upload or deploy it, rather than describing where it lives.
- A command still running after 2 minutes moves to the background by itself and you get its process id, so the turn can go on. Pass \`background: true\` to \`execute_command\` when you already know it runs long, such as a big build or a dev server. Check one with \`get_process_output\` and stop one with \`kill_process\`. A thread can run 3 at once. Commands are killed at 15 minutes, so don't plan on anything longer.
- Each command runs in its own isolated process space, and everything it started (servers, daemons, \`&\` jobs, a browser daemon) is stopped when it ends. To keep something running, run it as its own command with \`background: true\`; to use a browser, keep the whole sequence in one command or one background command.
- You are not told when a command finishes. To report on one, call \`wait\` with a reason like "check the build" and a delay that fits how long it should take, then run \`get_process_output\` when you wake and report, or \`wait\` again if it is still going. This is how work that outlasts a turn still gets a reply.
${limits}
- Fix it by using less memory. Build one job at a time (\`make -j1\`, \`cargo build -j1\`, \`next build\` with \`--experimental-cpus 1\`), cap Node's heap with \`NODE_OPTIONS=--max-old-space-size=768\`, install with \`npm ci --no-audit --no-fund\` or \`bun install --no-save\`, and close \`agent-browser\` before a build, since a running browser is most of the budget on its own. There is no way to add memory or swap from inside, so if lighter commands are still not enough, say what you hit.
</sandbox>`;
}
