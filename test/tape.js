var tape = require('tape');
var _test = require('tape-promise').default; // <---- notice 'default'

/*
 * tape >= 5.11 captures console.log when the harness is created, which
 * happens before karma-tap wraps console.log when the browser starts.
 * Read the live console.log on every output line, so karma-tap captures
 * the TAP results.
 */
function tapToConsole(stream) {
  var line = '';

  function flush() {
    if (line) {
      console.log(line);
      line = '';
    }
  }

  stream.on('data', function (chunk) {
    var text = typeof chunk === 'string' ? chunk : String(chunk);
    for (var i = 0; i < text.length; i += 1) {
      if (text.charAt(i) === '\n') {
        flush();
      } else {
        line += text.charAt(i);
      }
    }
  });

  stream.on('end', flush);

  return stream;
}

/*
 * Creating the output stream starts the tape run loop. tape.js loads before
 * the test files, so if the harness is created at load time, the run loop
 * fires with zero tests registered, prints the "# ok" summary before
 * karma-tap wraps console.log, and closes the harness. Tests registered
 * afterwards never run and karma-tap captures nothing, so the browser sits
 * idle until karma's 30s no-activity timeout kills it ("No tests found").
 * Create the stream at the first test registration instead: registrations
 * complete synchronously within that script's evaluation, before the run
 * loop fires.
 */
function lazyStreamTape(tapeModule) {
  var started = false;

  function lazyTape() {
    if (!started) {
      started = true;
      tapToConsole(tapeModule.createStream());
    }
    return tapeModule.apply(this, arguments);
  }

  return lazyTape;
}

module.exports = _test(lazyStreamTape(tape));
