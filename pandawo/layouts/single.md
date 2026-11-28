{{- $raw := strings.TrimLeft " \n\r\t" .RawContent -}}
{{- if not (hasPrefix $raw "# ") -}}
# {{ .Title }}

{{ end -}}
{{ $raw }}
