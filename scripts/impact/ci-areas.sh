# Sourced from the CI classifier; aggregate only on the brief path.
unset GITHUB_OUTPUT
emit_row() {
  local a
  for a in "${AREAS[@]}"; do
    if [[ "${AREA_VAL[$a]}" == true ]]; then printf '%s ' "$a"; fi
  done
  printf '\n'
}
while IFS= read -r -d '' path; do
  if [[ $aggregate == 0 ]]; then
    for a in "${AREAS[@]}"; do AREA_VAL["$a"]=false; done
  fi
  classify_path "$path"
  if [[ $aggregate == 0 ]]; then emit_row; fi
done
if [[ $aggregate == 1 ]]; then emit_row; fi
