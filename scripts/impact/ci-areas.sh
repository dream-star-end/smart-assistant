# Classify NUL-separated paths independently. Sourced after CI classifier definitions by replay.mjs only.

unset GITHUB_OUTPUT
while IFS= read -r -d '' path; do
 for a in "${AREAS[@]}"; do AREA_VAL["$a"]=false; done
 classify_path "$path"
 for a in "${AREAS[@]}"; do if [[ "${AREA_VAL[$a]}" == true ]]; then printf "%s " "$a"; fi; done
 printf '\n'
done
