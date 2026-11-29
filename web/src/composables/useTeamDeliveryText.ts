import english from '../i18n/team-delivery.en.json'
import { useLocale } from './useLocale'

export function useTeamDeliveryText() {
  const { locale } = useLocale()
  const messages: Record<string, string> = english
  function copyText(source: string, values: readonly unknown[] = []) {
    const pattern = locale.value === 'en' && Object.prototype.hasOwnProperty.call(messages, source)
      ? messages[source]
      : source
    return pattern.replace(/\{(\d+)\}/g, (token, index: string) =>
      Number(index) < values.length ? String(values[Number(index)] ?? '') : token)
  }
  return { copyText }
}
