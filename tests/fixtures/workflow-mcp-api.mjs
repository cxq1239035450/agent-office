// The stdio server runs in a child process. Replace only its outbound HTTP boundary.
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  if (request.headers.get('X-Agent-Office-Token') !== 'workflow-test-token') {
    return Response.json({ message: 'Invalid session' }, { status: 401 });
  }
  const { origin, pathname } = new URL(request.url);
  const room = '/api/rooms/room%2Fblue';
  if (origin === 'http://office.invalid' && pathname === room + '/agents/translator/dispatch' && request.method === 'POST') {
    const body = await request.json();
    if (body.isolateWorktree && body.async === false) {
      return Response.json({ task: { id: 'translation', status: 'completed', review: { status: 'reviewing' } } });
    }
  }
  if (origin === 'http://office.invalid' && pathname === room + '/tasks/translation' && request.method === 'GET') {
    return Response.json({ id: 'translation', status: 'completed', review: { status: 'superseded', reworkTaskId: 'fix' } });
  }
  if (origin === 'http://office.invalid' && pathname === room + '/tasks/wait' && request.method === 'POST') {
    const body = await request.json();
    if (body.taskIds?.[0] === 'translation') {
      return Response.json({ allCompleted: true, tasks: [{
        id: 'translation', effectiveTaskId: 'fix', status: 'completed', summary: 'Updated page',
        review: { status: 'changes_requested', round: 2, issues: ['Missing placeholder'], evidence: ['fr.json'] },
      }] });
    }
  }
  const roomRuns = '/api/rooms/room%2Fblue/workflows';
  if (origin === 'http://office.invalid' && pathname === roomRuns && request.method === 'POST') {
    return Response.json(await request.json(), { status: 201 });
  }
  if (origin === 'http://office.invalid' && pathname === roomRuns + '/run%2F7' && request.method === 'GET') {
    return Response.json({ id: 'run/7', status: 'suspended' });
  }
  return Response.json({ message: 'Run not found in current room' }, { status: 404 });
};
