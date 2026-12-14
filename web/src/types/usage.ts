export type UsageRange='today'|'7d'|'14d'|'30d'|'all'
export interface UsageAmounts {input:string|null;output:string|null;cache_read:string|null;cache_create:string|null;total:string|null;requests:string|null}
export interface UsageComposition extends Pick<UsageAmounts, 'input' | 'output' | 'cache_read' | 'cache_create'> {
  known_total: string | null
  unknown_total: string | null
}
export interface UsagePeriod extends UsageAmounts {
  composition?: UsageComposition
  confirmed_requests?: string
}
export interface UsageBucket extends UsagePeriod {
  bucket_start: string
  end_exclusive: string
  partial_period: boolean
  coverage: string
}
export interface UsageDay extends UsagePeriod {date: string; coverage: string}
export interface UsageMeta {report_state?:'ready'|'updating';contract:'personal-v1';scope:{kind:'personal';daemon:string};range:UsageRange;as_of:string;requested_from:string;to_exclusive:string;display_from:string;granularity:string;coverage:string;snapshot_token:string;revision:string}
export interface UsageDashboard {composition?:UsageComposition;meta:UsageMeta;hosts:{daemon_id:string;name:string;historical:boolean}[];overview:Record<string,UsageAmounts>;analysis:UsageAmounts&{series:UsageBucket[];granularity:string;coverage:string};distributions:Record<string,any[]>;heatmap:{days:UsageDay[];active_days:number;peak:UsageDay|null;requested_from:string;to_exclusive:string};unattributed_total:string|null}
