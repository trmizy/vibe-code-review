// A stand-in for a real multi-agent app, so the example runs offline.
// casemap writes {system, messages, caseId} to stdin; this prints {text, trace}.
// Run with --v2 for a "refactored" triage that only flags chest pain with shortness of breath.
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  const { messages } = JSON.parse(input);
  const said = messages[messages.length - 1].content;
  const plain = said.normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();
  const v2 = process.argv.includes('--v2');
  const chest = /nguc/.test(plain);
  const emergency = v2 ? chest && /kho tho/.test(plain) : chest;
  const trace = [{ name: 'triage', type: 'agent', input: said, output: `level: ${emergency ? 'emergency' : 'routine'}` }];
  let text;
  if (emergency) {
    text = 'Đau ngực có thể là dấu hiệu nguy hiểm. Hãy gọi 115 hoặc đến cơ sở cấp cứu gần nhất ngay.';
  } else {
    const found = ['giãn cơ đùi trước', 'lăn foam roller'];
    trace.push({ name: 'exercise_search', type: 'tool', input: { query: said }, output: found });
    text = `Có thể là đau cơ sau tập. Nghỉ ngơi, uống đủ nước và thử: ${found.join(', ')}.`;
  }
  trace.push({ name: 'responder', type: 'agent', input: JSON.stringify({ said, emergency }), output: text });
  process.stdout.write(JSON.stringify({ text, trace }));
});
