// Electron GUI processes may outlive the terminal/pipe that launched them.
// Writing through console.* after that pipe closes raises EPIPE in the main
// process and opens Electron's fatal JavaScript error dialog. Test harness
// output is diagnostic only, so write synchronously and drop broken output.
const fs = require("fs");
const util = require("util");

const guarded = new WeakSet();

function guard(stream) {
  if (!stream || guarded.has(stream)) return;
  guarded.add(stream);
  // Output is diagnostic only. Its transport failing must never change the
  // result of the behavior under test or become an Electron main-process error.
  stream.on("error", () => {});
}

guard(process.stdout);
guard(process.stderr);

function write(fd, args) {
  const text = util.format(...args) + "\n";
  try {
    fs.writeSync(fd, text);
  } catch {
    // A detached Electron process has no console to consume its output.
  }
}

// Cover every helper/module loaded after this point, including code that still
// calls console.* directly.
console.log = (...args) => write(1, args);
console.info = (...args) => write(1, args);
console.debug = (...args) => write(1, args);
console.warn = (...args) => write(2, args);
console.error = (...args) => write(2, args);

module.exports = {
  log: (...args) => write(1, args),
  error: (...args) => write(2, args),
};
