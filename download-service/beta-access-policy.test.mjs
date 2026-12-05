import {test} from 'node:test';
import assert from 'node:assert/strict';
import {betaRoutes, activeBetaKey, betaAccessDenied} from './beta.mjs';
const req = (path='/beta/status',version='Beta v2.86',method='GET') => new Request('https://example.test'+path,
  {method,headers:{'X-Rush-Version':version}});
const env = policy => ({BETA_DB:{prepare(){throw Error('Disabled access reached DB');}},BETA_ACCESS_POLICY:JSON.stringify(policy)});
test('policy unset leaves normal access evaluation unchanged',()=>assert.equal(betaAccessDenied(req(),{}),null));
test('global switch rejects status and login, including old clients with no version',async()=>{
  for (const [path,method] of [['/beta/status','GET'],['/beta/login','POST']]) {
    const response=await betaRoutes(req(path,'',method),env({disabled:true}));
    assert.equal(response.status,403); assert.match((await response.json()).error,/owner/);
  }
});
test('version switch targets exactly the selected version',async()=>{
  const setting=env({blocked_versions:['Beta v2.85.11']});
  assert.equal((await betaRoutes(req('/beta/status','Beta v2.85.11'),setting)).status,403);
  assert.equal(betaAccessDenied(req(),setting),null);
  assert.equal(betaAccessDenied(req('/beta/status',''),setting),null);
});
test('downloads and shared services cannot authenticate under global switch',async()=>{
  for (const path of ['/beta/client','/schem/share','/chat/messages'])
    assert.equal(await activeBetaKey(req(path),env({disabled:true})),null);
});
test('malformed policy fails closed, explicit off restores access',async()=>{
  for (const value of ['broken','null','[]','{"disabled":"false"}','{"blocked_versions":[1]}'])
    assert.equal((await betaRoutes(req(),{...env({}),BETA_ACCESS_POLICY:value})).status,503);
  assert.equal(betaAccessDenied(req(),env({disabled:false,blocked_versions:[]})),null);
});
test('admin routes stay reachable for recovery under global switch',async()=>{
  assert.equal((await betaRoutes(req('/admin/stats'),env({disabled:true}))).status,503);
});
