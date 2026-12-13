import assert from 'node:assert/strict';
import test from 'node:test';
import { providerSaveRequest } from '../src/shared/comfy-providers.js';
import type { ProviderProfile } from '../src/shared/comfy.js';

const profile: ProviderProfile = {
  id: 'saved', name: '视频', protocol: 'ark', baseUrl: 'https://vendor.invalid/api/',
  models: { video: 'video' }, revision: 9, credentialRevision: 3, configured: false,
};

test('restoring an existing provider reference sends its original identity without configuration edits', () => {
  const draft = { ...profile, name: 'changed', models: {}, baseUrl: 'https://another.invalid/' };
  const request = providerSaveRequest('project', profile, draft, 'example-key');
  assert.deepEqual(request, {
    projectId: 'project', op: 'restore', id: 'saved', protocol: 'ark', baseUrl: profile.baseUrl,
    expectedRevision: 9, credentialRevision: 3, key: 'example-key', allowInsecureHttp: false,
  });
  assert.throws(() => providerSaveRequest('project', profile, draft, ''), /原连接/);
  const http = { ...profile, baseUrl:'http://local.invalid/' };
  assert.throws(() => providerSaveRequest('project', http, draft, 'example-key'), /HTTP/);
  assert.equal(providerSaveRequest('project', http, { ...draft, allowInsecureHttp:true }, 'example-key').op, 'restore');
});

test('new profiles and ordinary edits use the versioned save command', () => {
  const draft = { name:'视频', protocol:'ark' as const, baseUrl:profile.baseUrl, models:profile.models };
  assert.deepEqual(providerSaveRequest('p', undefined, draft, 'test'), {
    projectId:'p', op:'save', expectedRevision:0, input:{ ...draft, key:'test' },
  });
  assert.deepEqual(providerSaveRequest('p', { ...profile, configured:true }, { ...draft, id:profile.id }, ''), {
    projectId:'p', op:'save', expectedRevision:9, input:{ ...draft, id:'saved', key:undefined },
  });
});
