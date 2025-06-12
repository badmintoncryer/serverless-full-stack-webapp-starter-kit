import { CfnOutput, Stack, Token } from 'aws-cdk-lib';
import * as dsql from 'aws-cdk-lib/aws-dsql';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

interface DatabaseProps {
}

export class Database extends Construct {
  readonly cluster: dsql.CfnCluster;
  readonly endpoint: string;

  constructor(scope: Construct, id: string, _props: DatabaseProps) {
    super(scope, id);

    const cluster = new dsql.CfnCluster(this, 'Cluster', {
      deletionProtectionEnabled: true,
    });

    this.cluster = cluster;

    this.endpoint = `${cluster.attrIdentifier}.dsql.${Stack.of(this).region}.on.aws`;

    new CfnOutput(this, 'ClusterEndpoint', {
      value: this.endpoint,
      description: 'The endpoint address of the database cluster',
    });
  }

  public getLambdaEnvironment() {
    return {
      DATABASE_ENDPOINT: this.endpoint,
    };
  }
}
