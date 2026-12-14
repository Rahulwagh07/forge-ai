import { Select } from '@base-ui/react/select'
import { ArrowDown01Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'

export type ModelOption = { route: string; name: string; model: string }

export function ModelSelect({
  models,
  value,
  onChange,
}: {
  models: ModelOption[]
  value: string
  onChange: (route: string) => void
}) {
  const selected = models.find((option) => option.route === value) ?? models[0]!
  return (
    <Select.Root value={selected.route} onValueChange={(route) => route && onChange(route)}>
      <Select.Trigger
        aria-label={`Model: ${selected.name} ${selected.model}`}
        className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-primary"
      >
        <span className="min-w-0">
          <span className="block truncate text-xs text-muted-foreground">{selected.name}</span>
          <span className="block truncate text-sm font-medium">{selected.model}</span>
        </span>
        <HugeiconsIcon
          icon={ArrowDown01Icon}
          size={14}
          className="shrink-0 text-muted-foreground"
        />
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner
          align="start"
          sideOffset={6}
          alignItemWithTrigger={false}
          className="z-50"
        >
          <Select.Popup className="w-72 max-w-[90vw] rounded-xl border bg-card p-1.5 text-card-foreground shadow-lg">
            <div className="px-2 py-1 text-xs text-muted-foreground">Model for this session</div>
            <Select.List className="max-h-64 overflow-auto">
              {models.map((option) => (
                <Select.Item
                  key={option.route}
                  value={option.route}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-2 outline-none data-highlighted:bg-muted"
                >
                  <Select.ItemText className="min-w-0 flex-1">
                    <span className="block text-xs text-muted-foreground">{option.name}</span>
                    <span className="block break-all text-sm font-medium">{option.model}</span>
                  </Select.ItemText>
                  <Select.ItemIndicator>
                    <HugeiconsIcon icon={Tick02Icon} size={16} className="text-primary" />
                  </Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  )
}
