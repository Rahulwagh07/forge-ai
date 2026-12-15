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
        className="flex min-w-0 max-w-[11rem] cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none"
      >
        <span className="truncate text-sm">
          {selected.name} {selected.model}
        </span>
        <HugeiconsIcon icon={ArrowDown01Icon} size={12} className="shrink-0 opacity-70" />
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner
          side="top"
          align="start"
          sideOffset={8}
          alignItemWithTrigger={false}
          className="z-50"
        >
          <Select.Popup className="max-h-64 w-72 max-w-[90vw] overflow-auto rounded-lg bg-card p-1 text-sm text-card-foreground shadow-lg outline-none">
            <Select.List>
              {models.map((option) => (
                <Select.Item
                  key={option.route}
                  value={option.route}
                  className="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 outline-none hover:bg-muted data-highlighted:bg-muted"
                >
                  <Select.ItemText className="min-w-0 flex-1">
                    <span className="block text-xs text-muted-foreground">{option.name}</span>
                    <span className="block break-all text-sm font-medium">{option.model}</span>
                  </Select.ItemText>
                  <Select.ItemIndicator>
                    <HugeiconsIcon icon={Tick02Icon} size={14} className="shrink-0 text-primary" />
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
