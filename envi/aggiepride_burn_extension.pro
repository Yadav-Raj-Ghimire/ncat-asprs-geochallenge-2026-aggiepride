;+
; :Description:
;    ENVI Toolbox button for judges and non-experts:
;      Toolbox > AggiePride > Burn Perimeter From Images
;    A dialog asks for the PRE-fire image and the POST-fire image, and optionally an official
;    perimeter (shapefile/GeoJSON) or the reported acres. The tool maps the burn, shows our
;    perimeter (yellow) and the official one (cyan) on the post-fire image, writes a shapefile
;    and a PNG map picture, and pops up acres, hectares, IoU/F1/precision/recall, missed and
;    false acres, and quality warnings.
;
; :Install (once):
;    Option 1 (automatic): open ENVI, then in the IDL console type
;        cd, '<folder with these files>'
;        .compile aggiepride_burn_extension
;        aggiepride_install
;      and restart ENVI.
;    Option 2 (by hand): copy aggiepride_burn_extension.pro into ENVI's Extensions Directory
;      (File > Preferences > Directories, e.g. %USERPROFILE%\.idl\envi\extensions6_3) and
;      burn_from_images.pro, burn_pipeline_envi.pro and BurnPerimeterFromImages.task into the
;      Custom Code Directory (e.g. %USERPROFILE%\.idl\envi\custom_code6_3), restart.
;
; :Without installing:
;    cd, '<folder with these files>'
;    .compile aggiepride_burn_extension
;    aggiepride_burn_run          ; same dialog, no Toolbox button
;-


pro aggiepride_burn_extension_extensions_init
  ; ENVI calls this at start-up for every .pro/.sav in the Extensions Directory
  compile_opt idl2
  e = envi(/CURRENT)
  if ~obj_valid(e) then return
  e.AddExtension, 'Burn Perimeter From Images', 'aggiepride_burn_extension', PATH='AggiePride'
end


function aggiepride_envi_dir, kind
  ; %USERPROFILE%\.idl\envi\<kind>* (newest), e.g. kind = 'extensions' or 'custom_code'
  compile_opt idl2
  home = getenv('USERPROFILE') ne '' ? getenv('USERPROFILE') : getenv('HOME')
  base = home + path_sep() + '.idl' + path_sep() + 'envi'
  cands = file_search(base + path_sep() + kind + '*', /TEST_DIRECTORY, COUNT=nc)
  if nc gt 0 then return, (cands[sort(cands)])[-1]
  return, base + path_sep() + kind + '6_3'
end


function aggiepride_dir
  ; folder that holds the task + helper .pro files: next to this file (not installed),
  ; otherwise ENVI's custom-code folder (installed)
  compile_opt idl2
  here = file_dirname(routine_filepath('aggiepride_burn_extension_extensions_init'))
  if file_test(filepath('burn_from_images.pro', ROOT_DIR=here)) then return, here
  return, aggiepride_envi_dir('custom_code')
end


pro aggiepride_burn_run, event
  compile_opt idl2
  e = envi(/CURRENT)
  if ~obj_valid(e) then e = envi()
  dir = aggiepride_dir()
  ; make sure the helpers are found even when this folder is not on IDL's path
  if strpos(!path, dir) lt 0 then !path = dir + path_sep(/SEARCH_PATH) + !path
  !null = where(strupcase(routine_info(/FUNCTIONS)) eq 'BFI_CORE', n1)
  if n1 eq 0 then resolve_routine, 'burn_from_images', /COMPILE_FULL_FILE

  task_file = filepath('BurnPerimeterFromImages.task', ROOT_DIR=dir)
  task = file_test(task_file) ? ENVITask(task_file) : ENVITask('BurnPerimeterFromImages')

  ; dialog: pre image, post image, smallest patch, offset, output names
  ok = e.UI.SelectTaskParameters(task)
  if ok ne 'OK' then return

  catch, err
  if err ne 0 then begin
    catch, /CANCEL
    !null = dialog_message(['The burn tool stopped:', !error_state.msg, '', $
      'Check that both images cover the fire, have green, NIR and SWIR bands,', $
      'and are surface reflectance (Sentinel-2 L2A or Landsat Collection 2).'], /ERROR, $
      TITLE='AggiePride burn perimeter')
    return
  endif
  task.Execute
  catch, /CANCEL

  ; burn_from_images itself adds every map to the ENVI view and Data Manager

  !null = dialog_message(strsplit(task.SUMMARY, string(10b), /EXTRACT), /INFORMATION, $
    TITLE='AggiePride burn perimeter')
end


pro aggiepride_install
  ; Extension file -> Extensions Directory (Toolbox button); helpers + task -> Custom Code
  ; Directory (kept out of the Extensions Directory so they do not show up as buttons).
  compile_opt idl2
  dir = file_dirname(routine_filepath('aggiepride_burn_extension_extensions_init'))
  ext = aggiepride_envi_dir('extensions')
  cc = aggiepride_envi_dir('custom_code')
  foreach d, [ext, cc] do if ~file_test(d, /DIRECTORY) then file_mkdir, d
  helpers = ['burn_from_images.pro', 'burn_pipeline_envi.pro', 'BurnPerimeterFromImages.task']
  foreach f, ['aggiepride_burn_extension.pro', helpers] do $
    if ~file_test(filepath(f, ROOT_DIR=dir)) then message, 'Missing ' + filepath(f, ROOT_DIR=dir)
  file_copy, filepath('aggiepride_burn_extension.pro', ROOT_DIR=dir), ext, /OVERWRITE
  foreach f, helpers do file_copy, filepath(f, ROOT_DIR=dir), cc, /OVERWRITE
  ; an older install put the extension file in custom_code: remove that copy
  old = filepath('aggiepride_burn_extension.pro', ROOT_DIR=cc)
  if file_test(old) then file_delete, old
  print, 'Toolbox button  -> ' + ext
  print, 'Helpers + task  -> ' + cc
  print, 'Restart ENVI: Toolbox > AggiePride > Burn Perimeter From Images'
end


pro aggiepride_burn_extension, event
  ; ENVI rule: the last routine in the file has the file's name; it is what the button runs
  compile_opt idl2
  aggiepride_burn_run, event
end
