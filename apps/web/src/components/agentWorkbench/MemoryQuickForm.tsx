import type { FormEvent } from "react";
import { Icon } from "../Icon";

interface Props {
  placeholder: string;
  submitLabel: string;
  value: string;
  saving: boolean;
  onChange: (value: string) => void;
  onSubmit: (e: FormEvent) => void;
}

/** 记忆 / SOP 页顶部的一行追加输入，提交后由服务端以追加方式写入对应 Markdown 文件。 */
export function MemoryQuickForm({
  placeholder,
  submitLabel,
  value,
  saving,
  onChange,
  onSubmit,
}: Props) {
  return (
    <form className="memory-quick-form" onSubmit={onSubmit}>
      <input
        className="field-input"
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button
        type="submit"
        className="btn btn-primary"
        disabled={saving || !value.trim()}
      >
        <Icon name="plus" size={14} />
        {submitLabel}
      </button>
    </form>
  );
}
