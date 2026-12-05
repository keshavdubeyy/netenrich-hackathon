// Static vocabulary for seed data. All organisations are fictional.

export interface DemoTenantSpec {
  slug: string;
  name: string;
  industry: string;
  plan: 'standard' | 'business' | 'enterprise';
  services: string[];
  regions: string[];
}

export const DEMO_TENANTS: DemoTenantSpec[] = [
  {
    slug: 'novabank', name: 'NovaBank', industry: 'banking', plan: 'enterprise',
    services: ['payments-api', 'core-ledger', 'card-authorization', 'mobile-banking-gateway', 'fraud-scoring'],
    regions: ['eu-west-1', 'eu-central-1'],
  },
  {
    slug: 'swiftcart', name: 'SwiftCart', industry: 'e-commerce', plan: 'enterprise',
    services: ['checkout-service', 'cart-api', 'product-search', 'inventory-sync', 'payment-gateway-proxy'],
    regions: ['us-east-1', 'us-west-2'],
  },
  {
    slug: 'medicore', name: 'MediCore', industry: 'healthcare', plan: 'enterprise',
    services: ['patient-records-api', 'appointment-scheduler', 'hl7-integration', 'ehr-sync', 'telehealth-video'],
    regions: ['us-east-1', 'us-east-2'],
  },
  {
    slug: 'cloudgrid', name: 'CloudGrid', industry: 'infrastructure', plan: 'enterprise',
    services: ['k8s-control-plane', 'object-storage', 'edge-load-balancer', 'dns-resolver', 'block-storage'],
    regions: ['us-east-1', 'eu-west-1', 'ap-southeast-1', 'ap-northeast-1'],
  },
  {
    slug: 'translink', name: 'TransLink', industry: 'logistics', plan: 'business',
    services: ['shipment-tracking', 'route-optimizer', 'fleet-telemetry', 'warehouse-management', 'carrier-edi'],
    regions: ['ap-southeast-1', 'eu-west-1'],
  },
];

/** Recurring failure signatures for demo tenants: the same problem firing repeatedly. */
export interface RecurringSignature {
  tenantSlug: string;
  service: string;
  environment: string;
  region: string;
  alertType: string;
  occurrences: number;
}

export const RECURRING_SIGNATURES: RecurringSignature[] = [
  { tenantSlug: 'novabank', service: 'card-authorization', environment: 'production', region: 'eu-west-1', alertType: 'error_rate_spike', occurrences: 18 },
  { tenantSlug: 'novabank', service: 'core-ledger', environment: 'production', region: 'eu-central-1', alertType: 'db_replication_lag', occurrences: 10 },
  { tenantSlug: 'swiftcart', service: 'checkout-service', environment: 'production', region: 'us-east-1', alertType: 'high_latency', occurrences: 16 },
  { tenantSlug: 'swiftcart', service: 'inventory-sync', environment: 'production', region: 'us-west-2', alertType: 'queue_backlog', occurrences: 8 },
  { tenantSlug: 'medicore', service: 'hl7-integration', environment: 'production', region: 'us-east-1', alertType: 'health_check_failed', occurrences: 12 },
  { tenantSlug: 'cloudgrid', service: 'k8s-control-plane', environment: 'production', region: 'ap-southeast-1', alertType: 'node_not_ready', occurrences: 14 },
  { tenantSlug: 'cloudgrid', service: 'object-storage', environment: 'production', region: 'us-east-1', alertType: 'disk_space_low', occurrences: 8 },
  { tenantSlug: 'translink', service: 'fleet-telemetry', environment: 'production', region: 'ap-southeast-1', alertType: 'memory_pressure', occurrences: 12 },
];

export interface AlertTypeSpec {
  /** Relative weights for critical / warning / info. */
  severityWeights: [number, number, number];
  metric: string;
  unit: string;
  /** [threshold, min observed, max observed] */
  range: [number, number, number];
  title: string;
  source: string;
}

export const ALERT_TYPES: Record<string, AlertTypeSpec> = {
  service_down:         { severityWeights: [1, 0, 0],    metric: 'up',                       unit: 'bool',    range: [1, 0, 0],        title: '{service} is down',                        source: 'prometheus' },
  health_check_failed:  { severityWeights: [8, 2, 0],    metric: 'healthcheck_success_ratio', unit: 'ratio',   range: [0.9, 0, 0.6],    title: 'Health checks failing for {service}',      source: 'synthetics' },
  error_rate_spike:     { severityWeights: [6, 4, 0],    metric: 'http_5xx_rate',             unit: 'percent', range: [2, 3, 35],       title: '5xx error rate elevated on {service}',     source: 'datadog' },
  high_latency:         { severityWeights: [3, 7, 0],    metric: 'http_p99_latency',          unit: 'ms',      range: [800, 900, 6000], title: 'p99 latency above SLO on {service}',       source: 'datadog' },
  node_not_ready:       { severityWeights: [5, 5, 0],    metric: 'kube_node_ready',           unit: 'nodes',   range: [0, 1, 6],        title: 'Kubernetes nodes NotReady for {service}',  source: 'prometheus' },
  db_replication_lag:   { severityWeights: [3, 7, 0],    metric: 'replica_lag_seconds',       unit: 's',       range: [30, 35, 900],    title: 'Replication lag on {service} database',    source: 'cloudwatch' },
  queue_backlog:        { severityWeights: [2, 8, 0],    metric: 'queue_depth',               unit: 'messages',range: [10000, 12000, 250000], title: 'Queue backlog growing for {service}', source: 'cloudwatch' },
  cpu_saturation:       { severityWeights: [1, 6, 3],    metric: 'cpu_utilization',           unit: 'percent', range: [85, 86, 100],    title: 'CPU saturation on {service}',              source: 'prometheus' },
  memory_pressure:      { severityWeights: [2, 7, 1],    metric: 'memory_utilization',        unit: 'percent', range: [90, 91, 99],     title: 'Memory pressure on {service}',             source: 'prometheus' },
  disk_space_low:       { severityWeights: [3, 6, 1],    metric: 'disk_free_percent',         unit: 'percent', range: [10, 1, 9],       title: 'Low disk space on {service}',              source: 'prometheus' },
  certificate_expiring: { severityWeights: [0, 3, 7],    metric: 'tls_cert_days_remaining',   unit: 'days',    range: [21, 2, 20],      title: 'TLS certificate expiring for {service}',   source: 'synthetics' },
  deployment_completed: { severityWeights: [0, 0, 1],    metric: 'deployment_status',         unit: 'event',   range: [0, 1, 1],        title: 'Deployment completed for {service}',       source: 'ci' },
  autoscaling_event:    { severityWeights: [0, 1, 9],    metric: 'replica_count',             unit: 'replicas',range: [0, 2, 40],       title: 'Autoscaling event on {service}',           source: 'cloudwatch' },
};

export const ENVIRONMENTS: Array<[string, number]> = [['production', 70], ['staging', 20], ['development', 10]];

export const REGIONS = ['us-east-1', 'us-east-2', 'us-west-2', 'eu-west-1', 'eu-central-1', 'ap-southeast-1', 'ap-northeast-1', 'sa-east-1'];

/** Industry -> plausible service names for generated tenants. */
export const INDUSTRY_SERVICES: Record<string, string[]> = {
  banking:        ['payments-api', 'ledger-service', 'kyc-verification', 'statement-generator', 'atm-gateway'],
  'e-commerce':   ['storefront', 'checkout-api', 'catalog-service', 'order-fulfillment', 'recommendations'],
  healthcare:     ['patient-portal', 'claims-processor', 'lab-results-api', 'pharmacy-gateway', 'scheduling'],
  infrastructure: ['api-gateway', 'metrics-pipeline', 'object-store', 'service-mesh', 'build-runners'],
  logistics:      ['tracking-api', 'dispatch-service', 'telematics-ingest', 'label-printing', 'customs-docs'],
  media:          ['video-transcoder', 'cdn-origin', 'content-api', 'ad-server', 'subscriptions'],
  saas:           ['web-app', 'auth-service', 'billing-service', 'webhooks-dispatcher', 'search-index'],
  gaming:         ['matchmaking', 'game-servers', 'leaderboards', 'player-profiles', 'store-api'],
  insurance:      ['quote-engine', 'policy-admin', 'claims-intake', 'document-store', 'underwriting-rules'],
  education:      ['lms-web', 'video-classroom', 'grading-service', 'enrollment-api', 'content-cdn'],
};

export const NAME_PREFIXES = [
  'Amber', 'Apex', 'Arbor', 'Aster', 'Basalt', 'Beacon', 'Birch', 'Bluefin', 'Brightwater', 'Cedar',
  'Cinder', 'Cobalt', 'Copper', 'Crescent', 'Driftwood', 'Ember', 'Fernhill', 'Flint', 'Foxglove', 'Granite',
  'Harbor', 'Hollow', 'Indigo', 'Ironleaf', 'Juniper', 'Kestrel', 'Lantern', 'Larkspur', 'Lumen', 'Maple',
  'Meadow', 'Mosaic', 'Northwind', 'Oakridge', 'Obsidian', 'Orchid', 'Pebble', 'Pinecrest', 'Quartz', 'Quill',
  'Ravenwood', 'Redwood', 'Saffron', 'Sagebrush', 'Silverline', 'Sparrow', 'Summit', 'Tidewater', 'Tundra', 'Velvet',
];

/** Suffix -> industry it implies. */
export const NAME_SUFFIXES: Array<[string, string]> = [
  ['Credit Union', 'banking'], ['Financial', 'banking'], ['Market', 'e-commerce'], ['Outfitters', 'e-commerce'],
  ['Health', 'healthcare'], ['Clinics', 'healthcare'], ['Cloud', 'infrastructure'], ['Networks', 'infrastructure'],
  ['Freight', 'logistics'], ['Couriers', 'logistics'], ['Studios', 'media'], ['Labs', 'saas'],
  ['Software', 'saas'], ['Games', 'gaming'], ['Mutual', 'insurance'], ['Academy', 'education'],
];

export const TEAMS = ['platform', 'payments', 'sre', 'backend', 'data', 'mobile', 'integrations', 'core'];
