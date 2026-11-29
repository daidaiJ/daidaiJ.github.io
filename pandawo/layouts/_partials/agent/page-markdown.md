{{- /* 单页 Markdown 的共享正文：/index.md 与 llms-full.txt 都从这里渲染，避免两份输出漂移。 */ -}}
{{- $raw := strings.TrimLeft " \n\r\t" .RawContent -}}
{{- $raw = replaceRE `(?s)^#\s+[^\n]*\n+` "" $raw -}}
{{- $raw = replaceRE `(?s)^(?:-{3,}\s*\n+)+` "" $raw -}}
{{- $md := .OutputFormats.Get "markdown" -}}
{{- $tags := .GetTerms "tags" -}}
# {{ .Title | strings.TrimSpace }}

{{ with .Description | strings.TrimSpace -}}
> {{ replace . "\n" "\n> " }}

{{ end -}}
{{- if or (not .Date.IsZero) $tags -}}
- {{ if not .Date.IsZero }}发布：{{ .Date.Format "2006-01-02" }}{{ else }}发布：—{{ end }}{{ with $tags }} · 标签：{{ range $index, $tag := . }}{{ if $index }}、{{ end }}{{ $tag.LinkTitle }}{{ end }}{{ end }}
{{ end -}}
{{- with $md -}}
- 原文：{{ $.Permalink }} · [Markdown]({{ .Permalink }})
{{ end -}}
{{- with .Site.Home.OutputFormats.Get "llms" -}}
- 索引：[llms.txt]({{ .Permalink }}){{ with $.Site.Home.OutputFormats.Get "llmsfull" }} · [全站合集]({{ .Permalink }}){{ end }}
{{ end -}}
{{- if $raw }}
---

{{ $raw }}
{{ end -}}
