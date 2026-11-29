{{- /* 面向 agent 的站点内容清单：/index.md 与 /llms.txt 共用，链接优先指向每页的 Markdown 输出。 */ -}}
{{- $posts := where .Site.RegularPages "Section" "post" -}}
{{- $posts = where $posts "Params.hidden" "!=" true -}}
{{- $posts = $posts.ByDate.Reverse -}}

## 文章

{{ range $posts -}}
{{- $url := .Permalink -}}
{{- with .OutputFormats.Get "markdown" }}{{ $url = .Permalink }}{{ end -}}
- [{{ .Title }}]({{ $url }})：{{ partial "data/description" . | htmlUnescape }}
{{ end -}}
{{- $menuPages := slice -}}
{{- range .Site.Menus.main -}}
    {{- with .Page -}}{{- $menuPages = $menuPages | append . -}}{{- end -}}
{{- end -}}
{{- with $menuPages }}

## 页面

{{ range . -}}
{{- $url := .Permalink -}}
{{- with .OutputFormats.Get "markdown" }}{{ $url = .Permalink }}{{ end -}}
- [{{ .Title }}]({{ $url }})：{{ partial "data/description" . | htmlUnescape }}
{{ end -}}
{{- end -}}
