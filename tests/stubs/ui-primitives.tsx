/**
 * Test stub for the @deepseek-ai/dsh-client-ui-primitives platform module.
 * The real package's node half imports katex CSS, which vitest cannot load;
 * atom behavior is upstream-owned and outside this plugin's test seams, so
 * tests stub at the package boundary (see vitest.config.ts alias).
 */
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, SVGProps } from 'react'

export type ButtonVariant = 'primary' | 'ghost' | 'outline' | 'toolbar'
export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error'

export function Button({ icon, className, children, ...rest }: {
  variant?: ButtonVariant
  size?: 'md' | 'sm'
  icon?: ReactNode
  className?: string
  children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={className} {...rest}>
      {icon != null ? icon : null}
      {children}
    </button>
  )
}

export function Pill({ active = false, className, children, onClick, ...rest }: {
  active?: boolean
  className?: string | undefined
  children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  if (!onClick) {
    return <span className={className} data-active={active ? 'true' : undefined}>{children}</span>
  }
  return (
    <button type="button" className={className} data-active={active ? 'true' : undefined} onClick={onClick} {...rest}>
      {children}
    </button>
  )
}

export function Input({ icon, className, ...rest }: {
  icon?: ReactNode
  className?: string
} & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <span className={className}>
      {icon != null ? icon : null}
      <input {...rest} />
    </span>
  )
}

export function StateDot({ state, size = 10, className }: {
  state: StateDotState
  size?: number | undefined
  className?: string | undefined
}) {
  return <span className={className} data-state={state} style={{ width: size, height: size }} aria-hidden="true" />
}

export function Modal({ open, title, description, children, footer }: {
  open: boolean
  onClose: () => void
  title: string
  closeLabel?: string
  description?: string
  children?: ReactNode
  footer?: ReactNode
  className?: string
  contentClassName?: string
  headless?: boolean
}) {
  if (!open) return null
  return (
    <div role="dialog" aria-label={title}>
      <h2>{title}</h2>
      {description !== undefined && <p>{description}</p>}
      {children !== undefined && <div>{children}</div>}
      {footer !== undefined && <div>{footer}</div>}
    </div>
  )
}

export function RiskConfirmation({ open, title, description, acknowledgeLabel, cancelLabel, confirmLabel, acknowledged, disabled = false, onAcknowledgedChange, onCancel, onConfirm }: {
  open: boolean
  title: string
  description: string
  acknowledgeLabel: string
  cancelLabel: string
  confirmLabel: string
  acknowledged: boolean
  disabled?: boolean
  onAcknowledgedChange: (acknowledged: boolean) => void
  onCancel: () => void
  onConfirm: () => void
}) {
  if (!open) return null
  return (
    <div role="dialog" aria-label={title}>
      <p>{description}</p>
      <label>
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={disabled}
          onChange={event => onAcknowledgedChange(event.currentTarget.checked)}
        />
        {acknowledgeLabel}
      </label>
      <button type="button" onClick={onCancel}>{cancelLabel}</button>
      <button type="button" disabled={disabled || !acknowledged} onClick={onConfirm}>{confirmLabel}</button>
    </div>
  )
}

export async function writeClipboard(text: string): Promise<void> {
  void text
}

export function IconChevronDownOutline14(props: SVGProps<SVGSVGElement>) {
  return <svg {...props} />
}

export function IconSearchOutline16(props: SVGProps<SVGSVGElement>) {
  return <svg {...props} />
}

export function IconCloseOutline16(props: SVGProps<SVGSVGElement>) {
  return <svg {...props} />
}

export function IconWarningOutline16(props: SVGProps<SVGSVGElement>) {
  return <svg {...props} />
}
