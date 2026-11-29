{{- $pages := .RegularPagesRecursive -}}
{{- $pages = where $pages "Params.hidden" "!=" true -}}
{{- $pages = $pages.ByDate.Reverse -}}
{{- $title := .Title | strings.TrimSpace -}}
{{- $description := .Description | strings.TrimSpace -}}
{{- $llms := .Site.Home.OutputFormats.Get "llms" -}}
{{- $full := .Site.Home.OutputFormats.Get "llmsfull" -}}
{{- $head := printf "# %s\n" $title -}}
{{- with $description }}{{ $head = printf "%s\n> %s\n" $head (replace . "\n" "\n> ") }}{{ end -}}
{{- $links := "" -}}
{{- with $llms -}}
    {{- $links = printf "- 索引：[llms.txt](%s)" .Permalink -}}
    {{- with $full }}{{ $links = printf "%s · [全站合集](%s)" $links .Permalink }}{{ end -}}
{{- end -}}
{{ $head }}
{{ with $links }}{{ . }}
{{ end -}}
{{- if $pages }}
---

{{ range $pages -}}
{{- $url := .Permalink -}}
{{- with .OutputFormats.Get "markdown" }}{{ $url = .Permalink }}{{ end -}}
- [{{ .Title }}]({{ $url }})：{{ partial "data/description" . | htmlUnescape }}
{{ end -}}
{{- end -}}
