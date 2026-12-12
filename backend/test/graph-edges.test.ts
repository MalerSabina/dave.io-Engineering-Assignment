import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { deriveEdges } from '../src/modules/graph/index.js';
import { buildPartitions } from '../src/modules/inventory-client/index.js';
import type { SimResource } from '../src/modules/inventory-client/index.js';

function res(type: string, attributes: Record<string, unknown>): SimResource {
  return {
    arn: `arn:aws:::test/${type}`,
    id: 'x',
    type,
    region: 'us-east-1',
    accountId: '784985674521',
    tags: {},
    version: 1,
    lastModified: '2025-12-10T00:00:00.000Z',
    attributes,
  };
}

describe('deriveEdges', () => {
  it('instance: subnet + SGs + profile by ARN', () => {
    const edges = deriveEdges(
      res('ec2:instance', {
        SubnetId: 'subnet-1',
        SecurityGroups: [{ GroupId: 'sg-a' }, { GroupId: 'sg-b' }],
        IamInstanceProfile: { Arn: 'arn:aws:iam::1:instance-profile/p', Id: 'X' },
      }),
    );
    assert.deepEqual(edges, [
      { kind: 'IN_SUBNET', ref: 'subnet-1', by: 'id' },
      { kind: 'USES_SG', ref: 'sg-a', by: 'id' },
      { kind: 'USES_SG', ref: 'sg-b', by: 'id' },
      { kind: 'USES_PROFILE', ref: 'arn:aws:iam::1:instance-profile/p', by: 'arn' },
    ]);
  });

  it('instance without profile: no USES_PROFILE', () => {
    const edges = deriveEdges(res('ec2:instance', { SubnetId: 's', SecurityGroups: [] }));
    assert.deepEqual(edges, [{ kind: 'IN_SUBNET', ref: 's', by: 'id' }]);
  });

  it('instance-profile: ASSUMES_ROLE by ARN', () => {
    const edges = deriveEdges(
      res('iam:role', {}), // control: roles themselves have no outgoing edges
    );
    assert.deepEqual(edges, []);
    const p = deriveEdges(
      { ...res('iam:instance-profile', {}), region: 'global', attributes: {
        Roles: [{ RoleName: 'r', Arn: 'arn:aws:iam::1:role/r' }],
      } },
    );
    assert.deepEqual(p, [{ kind: 'ASSUMES_ROLE', ref: 'arn:aws:iam::1:role/r', by: 'arn' }]);
  });

  it('lambda: role by ARN + VPC subnets/SGs; non-VPC lambda has role only', () => {
    const vpc = deriveEdges(
      res('lambda:function', {
        Role: 'arn:aws:iam::1:role/exec',
        VpcConfig: { SubnetIds: ['s1', 's2', 's1'], SecurityGroupIds: ['sg-1'] },
      }),
    );
    assert.deepEqual(vpc, [
      { kind: 'USES_ROLE', ref: 'arn:aws:iam::1:role/exec', by: 'arn' },
      { kind: 'IN_SUBNET', ref: 's1', by: 'id' },
      { kind: 'IN_SUBNET', ref: 's2', by: 'id' },
      { kind: 'USES_SG', ref: 'sg-1', by: 'id' },
    ]);
    const plain = deriveEdges(res('lambda:function', { Role: 'arn:aws:iam::1:role/exec' }));
    assert.deepEqual(plain, [{ kind: 'USES_ROLE', ref: 'arn:aws:iam::1:role/exec', by: 'arn' }]);
  });

  it('volume: ATTACHED_TO per attachment; available volume has none', () => {
    const attached = deriveEdges(
      res('ec2:volume', { Attachments: [{ InstanceId: 'i-1' }] }),
    );
    assert.deepEqual(attached, [{ kind: 'ATTACHED_TO', ref: 'i-1', by: 'id' }]);
    assert.deepEqual(deriveEdges(res('ec2:volume', { State: 'available', Attachments: [] })), []);
  });

  it('address: ASSOCIATED_WITH only when attached', () => {
    assert.deepEqual(deriveEdges(res('ec2:address', { InstanceId: 'i-9' })), [
      { kind: 'ASSOCIATED_WITH', ref: 'i-9', by: 'id' },
    ]);
    assert.deepEqual(deriveEdges(res('ec2:address', { PublicIp: '1.2.3.4' })), []);
  });

  it('route-table: vpc + explicit assocs + main assoc (live shape)', () => {
    const edges = deriveEdges(
      res('ec2:route-table', {
        VpcId: 'vpc-1',
        Associations: [
          { RouteTableAssociationId: 'a1', SubnetId: 'subnet-1', Main: false },
          { RouteTableAssociationId: 'a2', Main: true },
        ],
      }),
    );
    assert.deepEqual(edges, [
      { kind: 'IN_VPC', ref: 'vpc-1', by: 'id' },
      { kind: 'EXPLICIT_ASSOC', ref: 'subnet-1', by: 'id' },
      { kind: 'MAIN_ASSOC', ref: 'vpc-1', by: 'id' },
    ]);
  });

  it('rds: SGs + subnet identifiers', () => {
    const edges = deriveEdges(
      res('rds:db-instance', {
        VpcSecurityGroups: [{ VpcSecurityGroupId: 'sg-1', Status: 'active' }],
        DBSubnetGroup: { Subnets: [{ SubnetIdentifier: 's1' }, { SubnetIdentifier: 's2' }] },
      }),
    );
    assert.deepEqual(edges, [
      { kind: 'USES_SG', ref: 'sg-1', by: 'id' },
      { kind: 'IN_SUBNET', ref: 's1', by: 'id' },
      { kind: 'IN_SUBNET', ref: 's2', by: 'id' },
    ]);
  });

  it('subnet/igw edges; vpc/s3/policy have none', () => {
    assert.deepEqual(deriveEdges(res('ec2:subnet', { VpcId: 'vpc-1' })), [
      { kind: 'IN_VPC', ref: 'vpc-1', by: 'id' },
    ]);
    assert.deepEqual(
      deriveEdges(res('ec2:internet-gateway', { Attachments: [{ VpcId: 'vpc-1' }] })),
      [{ kind: 'ATTACHED_TO_VPC', ref: 'vpc-1', by: 'id' }],
    );
    for (const t of ['ec2:vpc', 's3:bucket', 'iam:policy', 'ec2:security-group', 'weird:new-type']) {
      assert.deepEqual(deriveEdges(res(t, { Anything: 1 })), [], t);
    }
  });

  it('ingest registry covers every cataloged type without throwing', () => {
    const resourceTypes = [
      'ec2:vpc', 'ec2:subnet', 'ec2:route-table', 'ec2:internet-gateway',
      'ec2:security-group', 'ec2:instance', 'ec2:volume', 'ec2:address',
      's3:bucket', 'iam:role', 'iam:policy', 'iam:instance-profile',
      'rds:db-instance', 'lambda:function',
    ];
    const catalog = {
      regions: ['us-east-1'],
      resourceTypes: resourceTypes.map((type) => ({
        type,
        scope: (type.startsWith('s3:') || type.startsWith('iam:') ? 'global' : 'regional') as
          | 'global'
          | 'regional',
      })),
    };
    assert.equal(buildPartitions(catalog).length, 10 + 4); // 10 regional + 4 global
    for (const type of resourceTypes) {
      assert.ok(Array.isArray(deriveEdges(res(type, {}))), type);
    }
  });
});
