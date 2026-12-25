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

tapToConsole(tape.createStream());

module.exports = _test(tape);
