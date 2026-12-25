// Offline operator command. No browser, network, task state or production writes.
import path from 'node:path';
import {readFile,writeFile,unlink} from 'node:fs/promises';
import {loadEnvironments,fingerprint} from '../src/shared/environment-access.js';
import {readEncryptedCredential} from '../src/shared/credential-vault.js';
import {stageWebsiteApplication} from '../src/shared/website-application-review.js';

const args=process.argv.slice(2);
if(args.length!==3)throw Error('Usage: node scripts/stage-website-application.mjs ENVIRONMENTS REVIEW NEW_FILE');
const [file,reviewFile,output]=args.map(s=>path.resolve(s));
const config=await loadEnvironments(file),review=JSON.parse(await readFile(reviewFile,'utf8'));
const directory=process.env.AGENTOS_CREDENTIAL_VAULT_DIR??path.join(path.dirname(file),'.credential-vault');
async function hasCredential(ref) {
  try {
    const v=await readEncryptedCredential(ref,{directory});
    if(!v.username||!v.password)throw Error('现有引用不是可复用的网页登录凭据');
    return true;
  } catch(error) {
    if(error.code==='CREDENTIAL_NOT_FOUND')return false;
    throw error;
  }
}
const staged=await stageWebsiteApplication(config,review,hasCredential);
await writeFile(output,JSON.stringify(staged.config,null,2)+'\n',{flag:'wx',mode:0o600});
try {
  if(fingerprint(await loadEnvironments(output))!==fingerprint(staged.config))throw Error('暂存配置回读不一致');
} catch(error) {
  await unlink(output);
  throw error;
}
console.log(JSON.stringify({staged:true,environmentId:staged.environmentId,reviewedReads:review.loginReads.length,
  before:fingerprint(config),after:fingerprint(staged.config)}));
