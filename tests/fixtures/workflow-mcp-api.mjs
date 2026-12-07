// The stdio server runs in a child process. Replace only its outbound HTTP boundary.
globalThis.fetch = async (url, init) => {
  const request = new Request(url, init);
  if (request.headers.get('X-Agent-Office-Token') !== 'workflow-test-token') {
    return Response.json({ message: 'Invalid session' }, { status: 401 });
  }
  const { origin, pathname } = new URL(request.url);
  const roomRuns = '/api/rooms/room%2Fblue/workflows';
  if (origin === 'http://office.invalid' && pathname === roomRuns && request.method === 'POST') {
    return Response.json(await request.json(), { status: 201 });
  }
  if (origin === 'http://office.invalid' && pathname === roomRuns + '/run%2F7' && request.method === 'GET') {
    return Response.json({ id: 'run/7', status: 'suspended' });
  }
  return Response.json({ message: 'Run not found in current room' }, { status: 404 });
};
