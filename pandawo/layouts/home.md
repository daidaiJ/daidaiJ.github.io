{{- $llms := "" -}}
{{- with .OutputFormats.Get "llms" }}{{ $llms = .Permalink }}{{ end -}}
{{- $full := "" -}}
{{- with .OutputFormats.Get "llmsfull" }}{{ $full = .Permalink }}{{ end -}}
{{- $nav := "" -}}
{{- with .OutputFormats.Get "navjson" }}{{ $nav = .Permalink }}{{ end -}}
{{- $postIndex := "" -}}
{{- with .Site.GetPage "/post" -}}{{- with .OutputFormats.Get "markdown" }}{{ $postIndex = .Permalink }}{{ end -}}{{- end -}}
# {{ .Site.Title }}

> {{ .Site.Params.description | default .Site.Params.sidebar.subtitle | plainify | htmlUnescape }}

{{ if or $llms $full $nav $postIndex -}}
- 机器索引：{{ with $llms }}[llms.txt]({{ . }}){{ end }}{{ with $full }}{{ if $llms }} · {{ end }}[全站合集]({{ . }}){{ end }}{{ with $postIndex }}{{ if or $llms $full }} · {{ end }}[文章索引]({{ . }}){{ end }}{{ with $nav }}{{ if or $llms $full $postIndex }} · {{ end }}[navigation.json]({{ . }}){{ end }}
{{ end }}
{{ partial "agent/site-index.md" . }}
