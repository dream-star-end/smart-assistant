import React, { useEffect, useState } from 'react';
import { Button, Image, ScrollView, Text, TextInput, View } from 'react-native';
import { registerRootComponent } from 'expo';
import * as Picker from 'expo-image-picker';
import { File, Paths } from 'expo-file-system';
import Storage from '@react-native-async-storage/async-storage';

function Inspection(){
  const [place,setPlace]=useState(''), [note,setNote]=useState(''), [photo,setPhoto]=useState('');
  const [status,setStatus]=useState('加载中'), [ready,setReady]=useState(false);
  async function attach(result){
    if(result?.canceled || !result?.assets?.[0]) return;
    const file=new File(Paths.document,'inspection-'+Date.now()+'.jpg');
    await new File(result.assets[0].uri).copy(file);
    setPhoto(file.name); setStatus('照片已选，请保存草稿');
  }
  useEffect(()=>{(async()=>{
    const old=JSON.parse(await Storage.getItem('draft-v1')||'{}');
    setPlace(old.place||'');setNote(old.note||'');setPhoto(old.photo||'');
    setStatus('仅存本机 · 可离线记录');
    setReady(true);
    const pending=await Picker.getPendingResultAsync();
    if(pending && !pending.code) await attach(pending);
  })().catch(()=>setStatus('读取失败，请检查本机存储'))},[]);
  async function shoot(){
    try{
      if(!(await Picker.requestCameraPermissionsAsync()).granted){setStatus('未授权拍照，仍可录入文字');return}
      await attach(await Picker.launchCameraAsync({quality:0.7}));
    }catch{setStatus('未能拍照，仍可录入文字')}
  }
  async function save(){
    if(!place.trim()){setStatus('请填写地点');return}
    try{await Storage.setItem('draft-v1',JSON.stringify({place,note,photo}));setStatus('已保存到本机')}
    catch{setStatus('保存失败，请检查存储空间')}
  }
  const box={padding:15,borderWidth:1,borderColor:'#acbfb7',borderRadius:12,fontSize:17,color:'#182f29'};
  return <ScrollView style={{backgroundColor:'#f7f8f3'}} contentContainerStyle={{padding:26,paddingTop:72,gap:18}}>
    <Text style={{fontSize:30,fontWeight:'700',color:'#164a3e'}}>巡检簿</Text>
    <TextInput editable={ready} style={box} placeholder="地点（必填）" placeholderTextColor="#596d65" value={place} onChangeText={setPlace} />
    <TextInput editable={ready} style={[box,{minHeight:110}]} multiline placeholder="巡检备注" placeholderTextColor="#596d65" value={note} onChangeText={setNote} />
    {photo ? <Image source={{uri:new File(Paths.document,photo).uri}} style={{height:230}} /> : null}
    <View style={{gap:12}}><Button disabled={!ready} title="拍照" onPress={shoot} />
    <Button disabled={!ready} title="保存到本机" onPress={save} color="#155b4b" /></View>
    <Text accessibilityLiveRegion="polite" style={{color:'#205744'}}>{status}</Text>
  </ScrollView>;
}
registerRootComponent(Inspection);
