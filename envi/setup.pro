;+
; AggiePride burn perimeter tool for ENVI 6.x - one-line installer.
;
; In ENVI's IDL console type (with your own folder path):
;     .run C:\Users\you\Downloads\AggiePride_ENVI_tool\setup
; then close and reopen ENVI. The button appears under
;     Toolbox > Extensions > AggiePride > Burn Perimeter From Images
;
; It copies the Toolbox extension into ENVI's Extensions Directory and the
; helper code + task into the Custom Code Directory (File > Preferences >
; Directories shows both). Nothing else on the computer is changed.
;-

function aggiepride_setup_dir, kind
  compile_opt idl2
  home = getenv('USERPROFILE') ne '' ? getenv('USERPROFILE') : getenv('HOME')
  base = home + path_sep() + '.idl' + path_sep() + 'envi'
  cands = file_search(base + path_sep() + kind + '*', /TEST_DIRECTORY, COUNT=nc)
  if nc gt 0 then return, (cands[sort(cands)])[-1]
  return, base + path_sep() + kind + '6_3'
end


pro aggiepride_setup
  compile_opt idl2
  src = file_dirname(routine_filepath('aggiepride_setup'))
  ext = aggiepride_setup_dir('extensions')
  cc  = aggiepride_setup_dir('custom_code')
  foreach d, [ext, cc] do if ~file_test(d, /DIRECTORY) then file_mkdir, d
  helpers = ['burn_from_images.pro', 'burn_pipeline_envi.pro', 'BurnPerimeterFromImages.task']
  foreach f, ['aggiepride_burn_extension.pro', helpers] do $
    if ~file_test(filepath(f, ROOT_DIR=src)) then message, 'Missing file: ' + filepath(f, ROOT_DIR=src)
  file_copy, filepath('aggiepride_burn_extension.pro', ROOT_DIR=src), ext, /OVERWRITE
  foreach f, helpers do file_copy, filepath(f, ROOT_DIR=src), cc, /OVERWRITE
  old = filepath('aggiepride_burn_extension.pro', ROOT_DIR=cc)    ; from an older install
  if file_test(old) then file_delete, old
  print, ''
  print, 'AggiePride tool installed.'
  print, '  Toolbox button  -> ' + ext
  print, '  Helper code     -> ' + cc
  print, 'Now close and reopen ENVI, then open:'
  print, '  Toolbox > Extensions > AggiePride > Burn Perimeter From Images'
end

aggiepride_setup
end
