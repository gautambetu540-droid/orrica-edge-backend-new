import assert from 'node:assert/strict';
import { prisma } from '../prisma/client';
import { canAccessCandidate, checkDuplicateCandidate, getCandidateChanges } from '../controllers/candidate.controller';

const own = { id: 'own', ownerRecruiterId: 'r1', name: 'Synthetic owned' };
const other = { id: 'other', ownerRecruiterId: 'r2', name: 'Synthetic unrelated', fullName: 'Synthetic unrelated', email: 'synthetic@example.test', phone: '9000000000', candidateCode: 'C123', applications: [] };
const unowned = { id: 'unowned', ownerRecruiterId: null, name: 'Synthetic unassigned' };
const rows = [own, other, unowned];
const user = { userId: 'r1', role: 'RECRUITER', email: 'r1@example.test' };
const match = (row:any, where:any): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key,value]:any)=>{
    if (key==='OR') return value.some((p:any)=>match(row,p));
    if (key==='AND') return (Array.isArray(value)?value:[value]).every((p:any)=>match(row,p));
    if (key === 'updatedAt') return true;
    if (typeof value === 'object' && value!==null) {
      if ('equals' in value) return row[key]===value.equals;
      return false;
    }
    return row[key]===value;
  });
};
const originalUser = prisma.user.findUnique;
const originalFirst = prisma.candidate.findFirst;
const originalMany = prisma.candidate.findMany;
(async () => {
  try {
    prisma.user.findUnique = (async () => ({ recruiterId:'REC-001' })) as any;
    prisma.candidate.findFirst = (async (query:any) => query.include ? other : rows.find(row=>match(row,query.where)) || null) as any;
    prisma.candidate.findMany = (async(query:any) => rows.filter(row=>match(row,query.where))) as any;
    assert.equal(await canAccessCandidate({user} as any, 'own'), true);
    assert.equal(await canAccessCandidate({user} as any, 'other'), false);
    assert.equal(await canAccessCandidate({user} as any, 'unowned'), false);
    assert.equal(await canAccessCandidate({user:{...user,role:'CANDIDATE'}} as any,'own'), false);
    let body:any; const res:any={status(){return this},json(value:any){body=value;return this}};
    const next=(error:any)=>{if(error)throw error};
    await checkDuplicateCandidate({user,body:{email:other.email}} as any,res,next);
    assert.equal(body.data.isDuplicate,true);
    assert.equal(body.data.candidate,null);
    assert(!JSON.stringify(body).includes(other.name));
    assert(!JSON.stringify(body).includes(other.phone));
    await getCandidateChanges({user,query:{}} as any,res,next);
    assert.deepEqual(body.data.changes.map((c:any)=>c.id),['own']);
    console.log('PASS: exact recruiter scope, fail-closed unassigned access, duplicate privacy, scoped changes');
  } finally {
    prisma.user.findUnique=originalUser;
    prisma.candidate.findFirst=originalFirst;
    prisma.candidate.findMany=originalMany;
    await prisma.$disconnect();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
