const params = new URLSearchParams(location.search);
history.replaceState(null, '', location.pathname);
try {
  if (!params.get('code') || !params.get('state') || params.has('error')) throw new Error('Authorization was not completed.');
  const response = await fetch('/api/jira/complete', {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({code:params.get('code'), state:params.get('state')})});
  if (!response.ok) {
    const data = await response.json();
    throw new Error(response.status === 401 ? 'Sign in and connect Jira again.' : data.detail);
  }
  location.replace('/#connections');
} catch (error) {
  document.getElementById('result').textContent = error.message;
}
