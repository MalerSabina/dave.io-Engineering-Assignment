import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adminRoleDetector } from '../src/modules/findings/adminRoles.js';
import { orphanedAttachmentDetector } from '../src/modules/findings/orphans.js';
import { publicBucketDetector } from '../src/modules/findings/publicBuckets.js';
import { publicInstanceDetector } from '../src/modules/findings/publicInstances.js';
import type { FindingsGraph, StoredNode } from '../src/modules/findings/types.js';

function node(partial: Partial<StoredNode> & { arn: string; type: string }): StoredNode {
  return {
    id: partial.arn.split('/').pop() ?? partial.arn,
    region: 'us-east-1',
    accountId: '1',
    version: 1,
    attributes: {},
    ...partial,
  };
}

interface Edge {
  from: string;
  to: string;
  kind: string;
}

class FakeGraph implements FindingsGraph {
  constructor(
    private readonly nodes: StoredNode[] = [],
    private readonly edges: Edge[] = [],
  ) {}

  async byType(type: string): Promise<StoredNode[]> {
    return this.nodes.filter((n) => n.type === type);
  }
  async node(arn: string): Promise<StoredNode | null> {
    return this.nodes.find((n) => n.arn === arn) ?? null;
  }
  async byId(id: string, accountId: string): Promise<StoredNode | null> {
    return this.nodes.find((n) => n.id === id && n.accountId === accountId) ?? null;
  }
  async outgoing(arn: string, kind: string): Promise<string[]> {
    return this.edges.filter((e) => e.from === arn && e.kind === kind).map((e) => e.to);
  }
  async incoming(arn: string, kind: string): Promise<string[]> {
    return this.edges.filter((e) => e.to === arn && e.kind === kind).map((e) => e.from);
  }
}

const PAB_OPEN = {
  BlockPublicAcls: false,
  IgnorePublicAcls: false,
  BlockPublicPolicy: false,
  RestrictPublicBuckets: false,
};
const PAB_LOCKED = {
  BlockPublicAcls: true,
  IgnorePublicAcls: true,
  BlockPublicPolicy: true,
  RestrictPublicBuckets: true,
};

describe('publicBucketDetector', () => {
  const allowPublic = JSON.stringify({
    Statement: [
      {
        Effect: 'Allow',
        Principal: '*',
        Action: 's3:GetObject',
        Resource: 'arn:aws:s3:::open/*',
      },
    ],
  });
  const denyOnly = JSON.stringify({
    Statement: [
      {
        Sid: 'DenyInsecureTransport',
        Effect: 'Deny',
        Principal: '*',
        Action: 's3:*',
        Resource: ['arn:aws:s3:::b', 'arn:aws:s3:::b/*'],
        Condition: { Bool: { 'aws:SecureTransport': 'false' } },
      },
    ],
  });

  it('flags public Allow, ignores Deny-only and PAB-blocked', async () => {
    const ctx = new FakeGraph([
      node({ arn: 'arn:aws:s3:::open', type: 's3:bucket', attributes: { Policy: allowPublic, PublicAccessBlock: PAB_OPEN } }),
      node({ arn: 'arn:aws:s3:::deny', type: 's3:bucket', attributes: { Policy: denyOnly, PublicAccessBlock: PAB_LOCKED } }),
      node({ arn: 'arn:aws:s3:::blocked', type: 's3:bucket', attributes: { Policy: allowPublic, PublicAccessBlock: PAB_LOCKED } }),
      node({ arn: 'arn:aws:s3:::bpp', type: 's3:bucket', attributes: { Policy: allowPublic.replace('open', 'bpp'), PublicAccessBlock: { ...PAB_OPEN, BlockPublicPolicy: true } } }),
      node({ arn: 'arn:aws:s3:::nopolicy', type: 's3:bucket', attributes: {} }),
      node({ arn: 'arn:aws:s3:::broken', type: 's3:bucket', attributes: { Policy: 'not-json', PublicAccessBlock: PAB_OPEN } }),
    ]);
    const found = await publicBucketDetector.detect(ctx);
    assert.deepEqual(found.map((f) => f.arn), ['arn:aws:s3:::open', 'arn:aws:s3:::bpp']);
  });

  it('flags AWS-principal-array and other-bucket scoping correctly', async () => {
    const ctx = new FakeGraph([
      node({ arn: 'arn:aws:s3:::arr', type: 's3:bucket', attributes: {
        Policy: JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: { AWS: ['arn:x', '*'] }, Action: 's3:*', Resource: '*' }] }),
        PublicAccessBlock: PAB_OPEN,
      } }),
      node({ arn: 'arn:aws:s3:::scoped', type: 's3:bucket', attributes: {
        Policy: JSON.stringify({ Statement: [{ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::other/*' }] }),
        PublicAccessBlock: PAB_OPEN,
      } }),
    ]);
    assert.deepEqual((await publicBucketDetector.detect(ctx)).map((f) => f.arn), ['arn:aws:s3:::arr']);
  });
});

describe('adminRoleDetector', () => {
  it('flags managed + inline admin, reports users, skips scoped roles', async () => {
    const ctx = new FakeGraph(
      [
        node({ arn: 'arn:role/managed', type: 'iam:role', attributes: {
          RoleName: 'm', AttachedPolicies: [{ PolicyName: 'AdministratorAccess', PolicyArn: 'arn:aws:iam::aws:policy/AdministratorAccess' }], RolePolicyList: [],
        } }),
        node({ arn: 'arn:role/inline', type: 'iam:role', attributes: {
          RoleName: 'i', AttachedPolicies: [], RolePolicyList: [{ Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] }],
        } }),
        node({ arn: 'arn:role/scoped', type: 'iam:role', attributes: {
          RoleName: 's', AttachedPolicies: [{ PolicyName: 'ReadOnly', PolicyArn: 'arn:p' }],
          RolePolicyList: [{ Statement: [{ Effect: 'Allow', Action: 's3:GetObject', Resource: '*' }] }],
        } }),
        node({ arn: 'arn:profile/p', type: 'iam:instance-profile', attributes: {} }),
        node({ arn: 'arn:instance/i', type: 'ec2:instance', attributes: {} }),
        node({ arn: 'arn:lambda/l', type: 'lambda:function', attributes: {} }),
      ],
      [
        { from: 'arn:profile/p', to: 'arn:role/managed', kind: 'ASSUMES_ROLE' },
        { from: 'arn:instance/i', to: 'arn:profile/p', kind: 'USES_PROFILE' },
        { from: 'arn:lambda/l', to: 'arn:role/managed', kind: 'USES_ROLE' },
      ],
    );
    const found = await adminRoleDetector.detect(ctx);
    assert.equal(found.length, 2);
    const managed = found.find((f) => f.arn === 'arn:role/managed')!;
    assert.deepEqual(managed.detail['usedBy'], ['arn:instance/i', 'arn:lambda/l']);
    assert.equal(managed.detail['inlineAdmin'], false);
  });
});

describe('adminRoleDetector — managed policy documents', () => {
  it('resolves attached policy documents, not names', async () => {
    const adminDoc = { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] };
    const scopedDoc = { Statement: [{ Effect: 'Allow', Action: 's3:Get*', Resource: '*' }] };
    const ctx = new FakeGraph([
      node({ arn: 'arn:policy/custom-admin', type: 'iam:policy', attributes: { Document: adminDoc } }),
      node({ arn: 'arn:policy/AdministratorAccess-lookalike', type: 'iam:policy', attributes: { Document: scopedDoc } }),
      node({ arn: 'arn:role/custom', type: 'iam:role', attributes: {
        RoleName: 'c', AttachedPolicies: [{ PolicyName: 'innocent', PolicyArn: 'arn:policy/custom-admin' }], RolePolicyList: [],
      } }),
      node({ arn: 'arn:role/lookalike', type: 'iam:role', attributes: {
        RoleName: 'l', AttachedPolicies: [{ PolicyName: 'AdministratorAccess', PolicyArn: 'arn:policy/AdministratorAccess-lookalike' }], RolePolicyList: [],
      } }),
    ]);
    assert.deepEqual((await adminRoleDetector.detect(ctx)).map((f) => f.arn), ['arn:role/custom']);
  });
});

describe('publicInstanceDetector', () => {
  function world(routes: unknown[], opts: { explicit?: boolean; igwAttached?: boolean } = {}) {
    const { explicit = true, igwAttached = true } = opts;
    const edges: Edge[] = [
      { from: 'arn:i', to: 'arn:sn', kind: 'IN_SUBNET' },
      { from: 'arn:sn', to: 'arn:vpc', kind: 'IN_VPC' },
      { from: 'arn:igw', to: 'arn:vpc2', kind: 'ATTACHED_TO_VPC' },
    ];
    if (explicit) edges.push({ from: 'arn:rt', to: 'arn:sn', kind: 'EXPLICIT_ASSOC' });
    else edges.push({ from: 'arn:rt', to: 'arn:vpc', kind: 'MAIN_ASSOC' });
    const nodes = [
      node({ arn: 'arn:i', type: 'ec2:instance' }),
      node({ arn: 'arn:sn', type: 'ec2:subnet' }),
      node({ arn: 'arn:vpc', id: 'vpc-1', type: 'ec2:vpc' }),
      node({ arn: 'arn:rt', type: 'ec2:route-table', attributes: { Routes: routes } }),
      node({ arn: 'arn:igw', id: 'igw-1', type: 'ec2:internet-gateway' }),
    ];
    if (igwAttached) {
      edges.push({ from: 'arn:igw', to: 'arn:vpc', kind: 'ATTACHED_TO_VPC' });
    } else {
      nodes.find((n) => n.arn === 'arn:igw')!.id = 'igw-9';
    }
    return new FakeGraph(nodes, edges);
  }

  const publicRoute = [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1', State: 'active' }];
  const localRoute = [{ DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local', State: 'active' }];

  it('flags explicit public route, clears local-only', async () => {
    assert.equal((await publicInstanceDetector.detect(world(publicRoute))).length, 1);
    assert.equal((await publicInstanceDetector.detect(world(localRoute))).length, 0);
  });

  it('resolves main route table and requires attached IGW', async () => {
    const viaMain = await publicInstanceDetector.detect(world(publicRoute, { explicit: false }));
    assert.equal(viaMain.length, 1);
    assert.equal(
      (await publicInstanceDetector.detect(world(publicRoute, { igwAttached: false }))).length,
      0,
    );
  });
});

describe('orphanedAttachmentDetector', () => {
  it('flags unattached volumes and EIPs only', async () => {
    const ctx = new FakeGraph([
      node({ arn: 'arn:vol/free', type: 'ec2:volume', attributes: { State: 'available', Attachments: [] } }),
      node({ arn: 'arn:vol/used', type: 'ec2:volume', attributes: { State: 'in-use', Attachments: [{ InstanceId: 'i-1' }] } }),
      node({ arn: 'arn:eip/free', type: 'ec2:address', attributes: { PublicIp: '1.2.3.4' } }),
      node({ arn: 'arn:eip/used', type: 'ec2:address', attributes: { AssociationId: 'a', InstanceId: 'i-1' } }),
    ]);
    const found = await orphanedAttachmentDetector.detect(ctx);
    assert.deepEqual(found.map((f) => f.arn).sort(), ['arn:eip/free', 'arn:vol/free']);
  });
});
